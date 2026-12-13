import type { PrismaClient } from "@prisma/client";

// Test-only: wraps a Prisma client so one model method rejects, either on the client itself or
// only inside interactive transactions, while every other call goes to the real database.
export type DbFault = {
  model: string;
  method: string;
  inTransaction: boolean;
  when?: (args: { data?: Record<string, unknown> }) => boolean;
};

function wrapModel(delegate: object, fault: DbFault) {
  return new Proxy(delegate, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== fault.method || typeof value !== "function") return value;
      return (args: { data?: Record<string, unknown> }) => {
        if (!fault.when || fault.when(args)) return Promise.reject(new Error(`injected_${fault.model}_${fault.method}`));
        return value.call(target, args);
      };
    },
  });
}

function wrapClient<T extends object>(client: T, fault: DbFault, faultHere: boolean): T {
  return new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === "$transaction" && typeof value === "function") {
        return (fn: (tx: object) => Promise<unknown>, options?: unknown) =>
          value.call(target, (tx: object) => fn(fault.inTransaction ? wrapClient(tx, fault, true) : tx), options);
      }
      if (faultHere && prop === fault.model) return wrapModel(value as object, fault);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function withDbFault(db: PrismaClient, fault: DbFault): PrismaClient {
  return wrapClient(db, fault, !fault.inTransaction);
}
