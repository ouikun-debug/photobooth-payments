export const MIN_PROMPTPAY_SATANG = 1000; // 10 THB minimum for Stripe PromptPay

export function validateVoucherUsability(voucher, nowIso) {
  if (!voucher) return { ok: false, error: 'voucher_not_found' };
  if (!voucher.enabled) return { ok: false, error: 'voucher_disabled' };
  if (voucher.max_uses !== null && voucher.max_uses !== undefined && voucher.used_count >= voucher.max_uses) {
    return { ok: false, error: 'voucher_exhausted' };
  }
  if (voucher.valid_from && nowIso < voucher.valid_from) {
    return { ok: false, error: 'voucher_not_started' };
  }
  if (voucher.valid_until && nowIso > voucher.valid_until) {
    return { ok: false, error: 'voucher_expired' };
  }
  return { ok: true };
}

export function validateTicketUsability(ticket, categoryId, nowIso) {
  if (!ticket) return { ok: false, error: 'ticket_not_found' };
  if (ticket.status !== 'unused') return { ok: false, error: `ticket_${ticket.status}` };
  if (ticket.expires_at && nowIso > ticket.expires_at) {
    return { ok: false, error: 'ticket_expired' };
  }
  if (ticket.category_id && categoryId && ticket.category_id !== categoryId) {
    return { ok: false, error: 'ticket_category_mismatch' };
  }
  return { ok: true };
}

export function calculateOrderPricing({ category, extraPrints = 0, voucher = null, ticket = null }) {
  if (!category || !category.enabled) {
    throw Object.assign(new Error('unknown_category'), { status: 400 });
  }
  const parsedExtra = Number(extraPrints || 0);
  if (!Number.isInteger(parsedExtra) || parsedExtra < 0) {
    throw Object.assign(new Error('invalid_extra_prints'), { status: 400 });
  }
  if (parsedExtra > 0 && !category.extra_print_enabled) {
    throw Object.assign(new Error('extra_prints_not_enabled'), { status: 400 });
  }
  if (parsedExtra > (category.max_extra_prints || 0) && category.extra_print_enabled) {
    throw Object.assign(new Error('extra_prints_exceeds_max'), { status: 400 });
  }
  if (voucher && ticket) {
    throw Object.assign(new Error('cannot_combine_voucher_and_ticket'), { status: 400 });
  }

  const baseAmount = category.price_satang;
  const effectiveExtra = ticket ? Math.max(parsedExtra, ticket.extra_prints || 0) : parsedExtra;
  const extraPrintAmount = category.extra_print_enabled
    ? effectiveExtra * (category.extra_print_price_satang || 0)
    : 0;
  const subtotal = baseAmount + extraPrintAmount;

  if (ticket) {
    return {
      baseAmount,
      extraPrints: effectiveExtra,
      extraPrintAmount,
      subtotal,
      discountAmount: subtotal,
      finalAmount: 0,
      paymentMethod: 'ticket',
    };
  }

  let discountAmount = 0;
  if (voucher) {
    if (voucher.discount_type === 'free') {
      discountAmount = subtotal;
    } else if (voucher.discount_type === 'fixed') {
      discountAmount = Math.min(subtotal, Math.max(0, voucher.discount_value || 0));
    } else if (voucher.discount_type === 'percent') {
      const pct = Math.min(100, Math.max(0, voucher.discount_value || 0));
      discountAmount = Math.min(subtotal, Math.round((subtotal * pct) / 100));
    } else {
      throw Object.assign(new Error('invalid_voucher_type'), { status: 400 });
    }
  }

  const finalAmount = subtotal - discountAmount;
  if (finalAmount === 0) {
    return {
      baseAmount,
      extraPrints: effectiveExtra,
      extraPrintAmount,
      subtotal,
      discountAmount,
      finalAmount: 0,
      paymentMethod: 'voucher_free',
    };
  }

  if (finalAmount < MIN_PROMPTPAY_SATANG) {
    throw Object.assign(new Error('below_minimum_promptpay_amount'), { status: 400 });
  }

  return {
    baseAmount,
    extraPrints: effectiveExtra,
    extraPrintAmount,
    subtotal,
    discountAmount,
    finalAmount,
    paymentMethod: 'promptpay',
  };
}
