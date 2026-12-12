export function canApplyBookingStatus(status: string, hasSlot: boolean): boolean {
  return status !== 'CONFIRMED' || hasSlot;
}
