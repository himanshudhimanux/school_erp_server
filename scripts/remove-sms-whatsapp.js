/**
 * One-off clean-up after SMS and WhatsApp (Twilio) were removed. Safe to run more than once.
 *
 *   npm run db:remove-sms-whatsapp
 *
 * - Removes 'sms' and 'whatsapp' from every school's alert channels and fee reminder channels.
 *   (The server already ignores them; this only tidies the stored settings.)
 * - Cancels SMS/WhatsApp notifications that were still queued, so they never wait forever.
 * Sent and failed SMS/WhatsApp records stay in the notification history.
 */
import mongoose from 'mongoose';
import { connectDB, disconnectDB } from '../src/config/db.js';

const GONE = ['sms', 'whatsapp'];

async function main() {
  await connectDB();
  const db = mongoose.connection.db;
  const schools = await db.collection('schools').updateMany(
    { $or: [{ 'settings.notifications.alertChannels': { $in: GONE } }, { 'settings.fees.reminders.channels': { $in: GONE } }] },
    { $pull: { 'settings.notifications.alertChannels': { $in: GONE }, 'settings.fees.reminders.channels': { $in: GONE } } },
  );
  // A fee reminder list left empty falls back to the default (app inbox + email).
  const emptied = await db.collection('schools').updateMany({ 'settings.fees.reminders.channels': { $size: 0 } }, { $set: { 'settings.fees.reminders.channels': ['in_app', 'email'] } });
  const queued = await db.collection('notifications').updateMany({ channel: { $in: GONE }, status: { $in: ['pending', 'queued'] } }, { $set: { status: 'cancelled', error: 'CHANNEL_REMOVED' } });
  console.log(`Schools updated: ${schools.modifiedCount} (fee reminder lists reset to default: ${emptied.modifiedCount})`);
  console.log(`Queued SMS/WhatsApp messages cancelled: ${queued.modifiedCount}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(disconnectDB);
