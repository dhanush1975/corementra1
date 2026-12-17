import { defineFunction } from '@aws-amplify/backend';

// Sends one saved email template to a list of people, when you press Send
// on the Automation screen. The dashboard splits a big list into calls of
// up to 25 people so each call finishes well inside the 30-second limit.
export const sendBulkEmail = defineFunction({
  name: 'send-bulk-email',
  entry: './handler.ts',
  timeoutSeconds: 30,
  environment: {
    SES_FROM_ADDRESS: 'contact@corementra.com',
  },
  // A resolver in the data schema that also uses the data API — grouped
  // with data to avoid a circular dependency between the stacks.
  resourceGroupName: 'data',
});
