/** Outgoing mail. Messages are kept in `outbox`; a real deployment would send them. */
export function createMailer() {
  const outbox = [];
  return {
    outbox,
    send(message) {
      outbox.push({ ...message, sentAt: new Date().toISOString() });
    },
  };
}
