export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export function notFoundHandler(_request, _response, next) {
  next(new HttpError(404, "Route not found."));
}

function safeErrorCode(code) {
  if (Number.isSafeInteger(code)) return code;
  return typeof code === "string" && /^[A-Z0-9_-]{1,32}$/i.test(code) ? code : undefined;
}

function safeStackFrames(error) {
  if (typeof error.stack !== "string") return [];
  return error.stack
    .split("\n")
    .slice(1)
    .filter((line) => /^\s*at\s/.test(line))
    .slice(0, 8)
    .map((line) => line.replace(/mongodb(?:\+srv)?:\/\/[^\s"'`<>]+/gi, "[REDACTED_MONGODB_URI]"));
}

export function errorHandler(error, request, response, _next) {
  const isInvalidJson = error.type === "entity.parse.failed";
  const status =
    isInvalidJson
      ? 400
      : Number.isInteger(error.status) && error.status >= 400 && error.status < 600
      ? error.status
      : error.name === "ValidationError" || error.name === "CastError"
        ? 400
        : error.code === 11000
          ? 409
          : 500;

  const diagnostic = {
    method: request.method,
    path: request.path,
    error: error.name ?? "Error",
    stack: safeStackFrames(error),
  };
  const code = safeErrorCode(error.code);
  if (code !== undefined) diagnostic.code = code;
  console.error("API request failed", diagnostic);

  const message = isInvalidJson
    ? "Request body must be valid JSON."
    : status === 400 || status === 401 || status === 403 || status === 404 || status === 409 || status === 503
      ? error.message
      : "An unexpected server error occurred.";

  response.status(status).json({
    error: {
      status,
      message,
    },
  });
}
