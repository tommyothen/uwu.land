import type { Env } from "../../src/worker";
import worker from "../../src/worker";

/** A worker's `fetch`, narrowed to the arguments the tests pass. */
export type TestFetch = (
	request: Request,
	env: Env,
	ctx: ExecutionContext
) => Promise<Response>;

export const workerFetch = worker.fetch as TestFetch;
