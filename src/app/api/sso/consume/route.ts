import { NextRequest, NextResponse } from 'next/server';
import { verifyJWT, signJWT, signEphemeralJWT } from '@/lib/auth';
import { fingerprintFromHeaders } from '@/lib/session';
import { connectToDatabase } from '@/components/(mongodb)/connectToDatabase';
import { USERS_COLLECTION_NAME } from '@/types/User';
import { ObjectId } from 'mongodb';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const url = req.nextUrl;
  const token = url.searchParams.get('token') || url.searchParams.get('sso') || '';
  const next = url.searchParams.get('next') || '/';
  if (!token) return NextResponse.redirect(new URL('/', url.origin));
  const payload = await verifyJWT(token);
  if (!payload) return NextResponse.redirect(new URL('/', url.origin));
  if (payload['purpose'] !== 'sso') return NextResponse.redirect(new URL('/', url.origin));
  const aud = typeof payload['aud'] === 'string' ? (payload['aud'] as string) : '';
  const role = typeof payload['role'] === 'string' ? (payload['role'] as string) : '';
  const iss = typeof payload['iss'] === 'string' ? (payload['iss'] as string) : '';
  if (aud !== 'chat') return NextResponse.redirect(new URL('/', url.origin));
  if (iss !== 'driver-hupuna') return NextResponse.redirect(new URL('/', url.origin));
  if (role !== 'driver') return NextResponse.redirect(new URL('/', url.origin));
  const tfp = typeof payload['fp'] === 'string' ? (payload['fp'] as string) : '';
  const fp = fingerprintFromHeaders({
    'user-agent': req.headers.get('user-agent') || '',
    'accept-language': req.headers.get('accept-language') || '',
  });
  if (!tfp || tfp !== fp) return NextResponse.redirect(new URL('/mini', url.origin));
  const userIdFromDriver = typeof payload['sub'] === 'string' ? (payload['sub'] as string) : '';
  const driverIdFromToken = typeof payload['driverId'] === 'string' ? (payload['driverId'] as string) : '';
  const driverId = driverIdFromToken || userIdFromDriver;
  let username = typeof payload['username'] === 'string' ? (payload['username'] as string) : '';
  let name = typeof payload['name'] === 'string' ? (payload['name'] as string) : '';
  if (!userIdFromDriver && !username) return NextResponse.redirect(new URL('/', url.origin));

  // Map sang user của Hupuna Chat theo username để đảm bảo đúng tài khoản trong hệ thống chat
  let chatUserId: string = '';
  try {
    const { db } = await connectToDatabase();
    const users = db.collection(USERS_COLLECTION_NAME);

    const usernameTrimmed = username.trim();
    const nameTrimmed = name.trim();

    const foundByDriverId = driverId ? await users.findOne({ driverId }) : null;
    const foundByUsername =
      !foundByDriverId && usernameTrimmed ? await users.findOne({ username: usernameTrimmed }) : null;
    const found = foundByDriverId || foundByUsername;

    if (found) {
      const foundRole =
        typeof (found as { role?: unknown }).role === 'string' ? String((found as { role?: unknown }).role) : '';
      const foundDriverId =
        typeof (found as { driverId?: unknown }).driverId === 'string'
          ? String((found as { driverId?: unknown }).driverId)
          : '';

      const isFromDriverId = Boolean(foundByDriverId);

      let canUseFound = true;
      if (foundRole !== 'driver') canUseFound = false;
      if (foundDriverId && driverId && foundDriverId !== driverId) canUseFound = false;

      if (canUseFound) {
        chatUserId =
          typeof found._id === 'object' && 'toHexString' in (found._id as ObjectId)
            ? (found._id as ObjectId).toHexString()
            : String(found._id);

        if (!isFromDriverId && !foundDriverId && driverId) {
          try {
            await users.updateOne({ _id: found._id }, { $set: { driverId } });
          } catch {}
        }

        if (!usernameTrimmed) {
          const foundUsername =
            typeof (found as { username?: unknown }).username === 'string'
              ? String((found as { username?: unknown }).username)
              : '';
          username = foundUsername;
        } else {
          username = usernameTrimmed;
        }
        if (!nameTrimmed) {
          const foundName =
            typeof (found as { name?: unknown }).name === 'string' ? String((found as { name?: unknown }).name) : '';
          name = foundName;
        } else {
          name = nameTrimmed;
        }
      }
    }

    if (!chatUserId) {
      const baseUsername = usernameTrimmed || (driverId ? `driver_${driverId}` : `driver_${Date.now()}`);
      const finalName = nameTrimmed || baseUsername;
      const randomPassword = crypto.randomBytes(32).toString('hex');
      const hashed = await bcrypt.hash(randomPassword, 12);

      const candidates = [baseUsername, `${baseUsername}_${crypto.randomBytes(3).toString('hex')}`];
      let insertedId: unknown = null;

      for (const candidateUsername of candidates) {
        try {
          const insertRes = await users.insertOne({
            username: candidateUsername,
            name: finalName,
            password: hashed,
            role: 'driver',
            driverId,
            createdAt: new Date(),
          });
          insertedId = insertRes.insertedId;
          username = candidateUsername;
          name = finalName;
          break;
        } catch (err) {
          const code =
            typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code?: unknown }).code) : null;
          if (code !== 11000) throw err;
        }
      }

      if (!insertedId) return NextResponse.redirect(new URL('/', url.origin));

      chatUserId =
        typeof insertedId === 'object' && insertedId && 'toHexString' in (insertedId as ObjectId)
          ? (insertedId as ObjectId).toHexString()
          : String(insertedId);
    }
  } catch {
    return NextResponse.redirect(new URL('/', url.origin));
  }

  if (!chatUserId) return NextResponse.redirect(new URL('/', url.origin));

  const sessionToken = await signJWT({ _id: chatUserId, username, name, fp, role: 'driver', driverId });
  const res = NextResponse.redirect(new URL(next || '/', url.origin));
  res.cookies.set('session_token', sessionToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    sameSite: 'lax',
    maxAge: 30 * 24 * 3600,
  });
  const refreshToken = await signEphemeralJWT(
    { purpose: 'refresh', sub: chatUserId, username, name, fp, aud: 'chat', role: 'driver', driverId },
    3650 * 24 * 3600,
  );
  res.cookies.set('refresh_token', refreshToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    sameSite: 'lax',
    maxAge: 3650 * 24 * 3600,
  });
  return res;
}
