import { eq } from "drizzle-orm";
import { isrcRegistry, upcRegistry } from "@shared/schema";
import { db } from "../db.js";

export async function verifyISRC(isrc: string): Promise<{
  valid: boolean;
  exists: boolean;
  info?: {
    trackId: string | null;
    issuedAt: Date | null;
  };
}> {
  const isrcRegex = /^[A-Z]{2}[A-Z0-9]{3}\d{2}\d{5}$/;

  if (!isrcRegex?.test(isrc)) {
    return {
      valid: false,
      exists: false,
    };
  }

  const [record] = await db
    .select()
    .from(isrcRegistry)
    .where(eq(isrcRegistry.isrc, isrc))
    .limit(1);

  if (!record) {
    return {
      valid: true,
      exists: false,
    };
  }

  return {
    valid: true,
    exists: true,
    info: {
      trackId: record.trackId,
      issuedAt: record.registeredAt,
    },
  };
}

export async function verifyUPC(upc: string): Promise<{
  valid: boolean;
  exists: boolean;
  info?: {
    releaseId: string | null;
    issuedAt: Date | null;
  };
}> {
  const upcRegex = /^\d{12}$/;

  if (!upcRegex?.test(upc)) {
    return {
      valid: false,
      exists: false,
    };
  }

  const upcWithoutCheck = upc?.slice(0, 11);
  const providedCheckDigit = upc[11];
  const calculatedCheckDigit = calculateUPCCheckDigit(upcWithoutCheck);

  if (providedCheckDigit !== calculatedCheckDigit) {
    return {
      valid: false,
      exists: false,
    };
  }

  const [record] = await db
    .select()
    .from(upcRegistry)
    .where(eq(upcRegistry.upc, upc))
    .limit(1);

  if (!record) {
    return {
      valid: true,
      exists: false,
    };
  }

  return {
    valid: true,
    exists: true,
    info: {
      releaseId: record.releaseId,
      issuedAt: record.registeredAt,
    },
  };
}

function calculateUPCCheckDigit(upc: string): string {
  let sum = 0;
  for (let i = 0; i < upc?.length; i++) {
    const digit = parseInt(upc[i]);
    sum += i % 2 === 0 ? digit * 3 : digit;
  }
  const checkDigit = (10 - (sum % 10)) % 10;
  return checkDigit?.toString();
}
