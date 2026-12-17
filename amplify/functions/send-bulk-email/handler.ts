import { Amplify } from 'aws-amplify';
import { generateClient } from 'aws-amplify/data';
import { getAmplifyDataClientConfig } from '@aws-amplify/backend/function/runtime';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import nodemailer from 'nodemailer';
import { env } from '$amplify/env/send-bulk-email';
import type { Schema } from '../../data/resource';

const { resourceConfig, libraryOptions } = await getAmplifyDataClientConfig(env);
Amplify.configure(resourceConfig, libraryOptions);
const client = generateClient<Schema>();

const ses = new SESv2Client();
const s3 = new S3Client();
const transporter = nodemailer.createTransport({ SES: { sesClient: ses, SendEmailCommand } });

export const MAX_PER_CALL = 25;
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

// Added to every email sent by hand, so anyone can ask to stop.
export const FOOTER =
  '\n\n—\nCoreMentra · contact@corementra.com\n' +
  'You are getting this email because you have been in touch with CoreMentra. ' +
  'To stop getting these emails, reply with "Unsubscribe".';

// What gets merged into {{name}}: one line, no control characters, capped.
export function mergeName(name: string) {
  return String(name || '').replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

export function fill(text: string, name: string) {
  return text.replaceAll('{{name}}', name).replaceAll('{{years}}', '');
}

// The subject goes into an email header: one line only.
export function oneLine(s: string) {
  return s.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
}

async function fetchFlyer(flyerKey: string | null | undefined) {
  if (!flyerKey || !flyerKey.startsWith('flyers/')) return null;
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: env.FLYER_BUCKET_NAME, Key: flyerKey }));
    const bytes = await res.Body?.transformToByteArray();
    if (!bytes) return null;
    return { filename: flyerKey.split('/').pop() || 'flyer.jpg', content: Buffer.from(bytes) };
  } catch (err) {
    console.error('Could not fetch flyer', flyerKey, err);
    return null;
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export const handler = async (event: { arguments: { templateId?: unknown; recipientIds?: unknown; batchId?: unknown } }) => {
  const { templateId, recipientIds, batchId } = event.arguments;
  if (typeof templateId !== 'string' || !ID_RE.test(templateId)) throw new Error('Bad template');
  if (typeof batchId !== 'string' || !ID_RE.test(batchId)) throw new Error('Bad batch');
  if (!Array.isArray(recipientIds) || recipientIds.length > MAX_PER_CALL) throw new Error(`Send to at most ${MAX_PER_CALL} people per call`);
  const ids = Array.from(new Set(recipientIds.filter((x): x is string => typeof x === 'string' && ID_RE.test(x))));

  const { data: template } = await client.models.EmailTemplate.get({ id: templateId });
  if (!template) throw new Error('Template not found');
  const subject = template.subject || '';
  const body = template.body || '';
  if (!subject.trim() || !body.trim()) throw new Error('The template needs a subject and a message');
  // Not the bare occasion: the daily sender skips anyone with a "Birthday"
  // log this year, and a hand-sent Birthday template mustn't block that.
  const label = `Sent by hand: ${template.name || template.occasion}`;
  const flyer = await fetchFlyer(template.flyerKey);

  let sent = 0, failed = 0, skipped = recipientIds.length - ids.length;
  const seen = new Set<string>();
  for (const id of ids) {
    const { data: p } = await client.models.Prospect.get({ id });
    const email = (p?.email || '').trim();
    if (!p || p.emailOptOut || !EMAIL_RE.test(email) || seen.has(email.toLowerCase())) { skipped++; continue; }
    seen.add(email.toLowerCase());
    const name = mergeName(p.name);
    const log = { recipientType: p.clientType ? 'Client' : 'Prospect', recipientId: p.id, recipientEmail: email, recipientName: p.name, occasion: label, templateId, batchId };
    try {
      await transporter.sendMail({
        from: env.SES_FROM_ADDRESS,
        to: email,
        subject: oneLine(fill(subject, name)),
        text: fill(body, name) + FOOTER,
        attachments: flyer ? [flyer] : [],
      });
      sent++;
      await client.models.EmailLog.create({ ...log, sentAt: new Date().toISOString(), status: 'Sent' });
    } catch (err) {
      failed++;
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error(`Failed to send to ${email}`, err);
      await client.models.EmailLog.create({ ...log, sentAt: new Date().toISOString(), status: 'Failed', errorMessage });
    }
    // Stay under the account's 14 emails a second.
    await sleep(100);
  }
  return { sent, failed, skipped };
};
