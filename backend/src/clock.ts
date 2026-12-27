let currentTime: () => Date = () => new Date();

export function serverNow(): Date {
  return new Date(currentTime().getTime());
}

export function setClockForTests(clock: (() => Date) | Date | null): void {
  currentTime = clock === null ? () => new Date() : clock instanceof Date ? () => clock : clock;
}
