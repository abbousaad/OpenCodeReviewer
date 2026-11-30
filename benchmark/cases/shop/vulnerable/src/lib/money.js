/** Percentage of an amount in cents, rounded half up. */
export const percentOf = (cents, percent) => Math.round((cents * percent) / 100);

export const formatCents = (cents, currency = 'EUR') =>
  new Intl.NumberFormat('en', { style: 'currency', currency }).format(cents / 100);
