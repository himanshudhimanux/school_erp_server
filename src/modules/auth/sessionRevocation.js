import { Session } from './session.model.js';
import { RefreshToken } from './refreshToken.model.js';

/** Ends one session and its unused refresh tokens. */
export async function revokeSession(sessionId, reason) {
  await Session.updateOne({ _id: sessionId, revokedAt: null }, { $set: { revokedAt: new Date(), revokeReason: reason } });
  await RefreshToken.deleteMany({ sessionId, usedAt: null });
}

/** Ends every open session of a user (optionally keeping one). Resolves to the number ended. */
export async function revokeAllSessions(userId, reason, { exceptSessionId } = {}) {
  const filter = { userId, revokedAt: null };
  if (exceptSessionId) filter._id = { $ne: exceptSessionId };
  const sessions = await Session.find(filter).select('_id').lean();
  const ids = sessions.map((s) => s._id);
  if (!ids.length) return 0;
  await Session.updateMany({ _id: { $in: ids } }, { $set: { revokedAt: new Date(), revokeReason: reason } });
  await RefreshToken.deleteMany({ sessionId: { $in: ids }, usedAt: null });
  return ids.length;
}
