import { Predicate, Schema } from "effect";

/**
 * A Schema for in-memory TUI values (Maps, Sets, service results) that never
 * leave the process. effect/ui uses Model and message Schemas for logging,
 * history restore, and hydration; the terminal app uses none of those, so
 * these values skip validation and have no JSON form.
 */
export const opaque = <T>(identifier: string): Schema.declare<T> =>
  Schema.declare<T>(Predicate.isUnknown as (input: unknown) => input is T, {
    identifier,
  });
