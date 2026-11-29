import { createMiddleware } from "@tanstack/react-start";

import { logger } from "../logger.js";
import { missingServerFunctionId, staleDeployResponse } from "./signal.js";

/**
 * A tab opened before a deploy can call a server function the new build no longer has. Start
 * answers that with a 500 and logs it as a server error, though it is expected after any deploy
 * that renames or removes a function. This answers it with the stale deploy signal and a
 * warning instead. Every other failure passes through untouched.
 */
export const staleServerFunctionMiddleware = createMiddleware().server(
  async ({ next, handlerType }) => {
    if (handlerType !== "serverFn") return next();
    try {
      return await next();
    } catch (error) {
      const serverFunctionId = missingServerFunctionId(error);
      if (serverFunctionId === undefined) throw error;
      logger.warn({ serverFunctionId }, "open tab called a server function from an earlier deploy");
      return staleDeployResponse();
    }
  },
);
