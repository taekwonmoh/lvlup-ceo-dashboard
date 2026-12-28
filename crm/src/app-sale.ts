/**
 * The number of an order a family paid in the members app (shop-app-orders.ts). It is the payment
 * number, the card claim's key and the shop sale's key at once, and it always starts like this. The
 * register never makes one. Every file that has to tell an app order from a register sale asks here.
 */
export const APP_SALE = 'app:';

export const isAppSale = (key: unknown): boolean => String(key ?? '').startsWith(APP_SALE);
