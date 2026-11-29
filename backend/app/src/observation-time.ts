import { BadRequestException } from "@nestjs/common";
import { foundation } from "./foundation";

const validateTime = foundation.compile<string>({ $ref: "foundation-v1#/$defs/Time" });

function parseTime(value: string) {
  if (!validateTime(value)) {
    throw new BadRequestException("Expected a date-time with a time zone");
  }
  const [, date, clock, seconds, fraction = "", zone, hours, minutes] =
    /^(\d{4}-\d\d-\d\d)[t\s](\d\d:\d\d):(\d\d)(?:\.(\d+))?(z|([+-]\d\d)(?::?(\d\d))?)$/i.exec(value)!;
  const offset = hours ? hours + ":" + (minutes ?? "00") : zone.toUpperCase();
  const leap = seconds === "60";
  const unixSeconds = Date.parse(date + "T" + clock + ":" + (leap ? "59" : seconds) + offset) / 1000;
  if (!Number.isFinite(unixSeconds)) {
    throw new BadRequestException("Invalid timestamp");
  }
  return { unixSeconds, leap, fraction: fraction.replace(/0+$/, "") };
}

export function timeKey(value: string, offsetSeconds = 0): string {
  const { unixSeconds, leap, fraction } = parseTime(value);
  // Keep the existing SQLite key format, including sub-millisecond precision.
  const whole = String(unixSeconds + offsetSeconds + 100_000_000_000).padStart(12, "0");
  return whole + (leap ? "1" : "0") + fraction;
}

export function normalizeTime(value: string): string {
  const { unixSeconds, leap, fraction } = parseTime(value.trim());
  let whole = new Date(unixSeconds * 1_000).toISOString().slice(0, -5);
  if (leap) whole = whole.slice(0, -2) + "60";
  if (whole.length !== 19) {
    throw new BadRequestException("UTC timestamp is outside the supported four-digit year range");
  }
  return whole + (fraction ? "." + fraction : "") + "Z";
}
