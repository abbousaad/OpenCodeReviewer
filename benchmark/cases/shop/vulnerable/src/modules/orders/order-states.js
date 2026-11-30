// `paying` holds an order while its charge is in flight.
export const ORDER_STATUSES = ['pending', 'paying', 'paid', 'shipped', 'cancelled', 'refunded'];

const TRANSITIONS = {
  pending: ['paying', 'paid', 'cancelled'],
  paying: ['paid', 'pending'],
  paid: ['shipped', 'cancelled', 'refunded'],
  shipped: ['refunded'],
  cancelled: [],
  refunded: [],
};

export const canTransition = (from, to) => TRANSITIONS[from]?.includes(to) ?? false;
