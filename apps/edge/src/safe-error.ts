/**
 * What may be said about an error in a log. The rule: a log never holds message text, item titles, emails or tokens,
 * and the message of an error we did not write can quote any of them (a failed query lists its values, a JSON error
 * quotes the text). So nothing is passed on unless it is known to be safe: the kind of error, a code from a fixed
 * list, texts from a fixed list, and where in the code it happened.
 */

/** Stands in for a text that is not on the list. */
export const LEFT_OUT = "Details left out";

/** Texts of ours, and fixed ones of the platform, that hold no value of anybody's. Add a new fixed text here. */
const KNOWN_TEXTS = new Set([
  LEFT_OUT,
  "A Buildpair ID query failed",
  "Couldn't make a Buildpair ID",
  "Couldn't delete the waiting email codes",
  "EMAIL_PROVIDER must be 'cloudflare' or 'resend' in production.",
  "TEST_LOGIN must not be set in production.",
  "RESEND_API_KEY is required for EMAIL_PROVIDER=resend.",
  "EMAIL binding is required for EMAIL_PROVIDER=cloudflare.",
  "push message too long",
  "Network connection lost.",
  "Cannot resolve Durable Object due to transient issue on remote node.",
  "Durable Object reset because its code was updated.",
  "Durable Object storage operation exceeded timeout which caused object to be reset.",
  "Durable Object is overloaded. Too many requests queued.",
  "Durable Object is overloaded. Requests queued for too long.",
  "Durable Object is overloaded. Too much data queued.",
  "Durable Object is overloaded. Too many requests for the same object within a 10 second window.",
  "Your account is generating too much load on Durable Objects. Please back off and try again later.",
  "Your account is doing too many concurrent storage operations. Please back off and try again later.",
]);
/** The same, for texts with a number, a setting's name or Cloudflare's own reference in them. */
const KNOWN_SHAPES = [
  /^Email provider returned \d{3}$/,
  /^Missing configuration: [A-Z_]+(?:, [A-Z_]+)*\. See apps\/edge\/README\.md\.$/,
  /^internal error(?:; reference = [a-z0-9]+)?$/,
];

/** SQLite's own names for what went wrong, longest first. Only these are ever read out of a message. */
const CODES = [
  ..."CONSTRAINT_PRIMARYKEY CONSTRAINT_FOREIGNKEY CONSTRAINT_NOTNULL CONSTRAINT_TRIGGER CONSTRAINT_UNIQUE".split(
    " ",
  ),
  ..."CONSTRAINT_CHECK CONSTRAINT_ROWID CONSTRAINT INTERRUPT READONLY CORRUPT MISMATCH CANTOPEN TOOBIG LOCKED".split(
    " ",
  ),
  ..."MISUSE SCHEMA NOMEM IOERR ABORT RANGE ERROR LIMIT AUTH BUSY FULL".split(" "),
].map((c) => `SQLITE_${c}`);

/** Yes or no facts the platform puts on an error between two objects. */
const FLAGS = ["remote", "overloaded", "retryable"];
/** Whether a property is one the platform sets itself. Any other means the error is not passed on as it is. */
const isPlain = (e: Thrown, key: string | symbol) =>
  key === "stack" ||
  key === "message" ||
  ((key === "durableObjectReset" || FLAGS.includes(String(key))) && typeof e[String(key)] === "boolean") ||
  (key === "durableObjectId" && /^[0-9a-f]{64}$/.test(text(e.durableObjectId)));

type Thrown = Record<string, unknown>;
const text = (v: unknown) => (typeof v === "string" ? v : "");
const isError = (v: unknown): v is Thrown => typeof v === "object" && v !== null && "stack" in v;

/** The name of the class, never a name that doesn't look like one. */
function kindOf(e: Thrown): string {
  const made = text((e.constructor as { name?: unknown } | undefined)?.name);
  const names = [text(e.name), made].filter((n) => /^[A-Z]\w{0,40}(?:Error|Exception)$/.test(n));
  return names[0] ?? "Error";
}

const codeOf = (e: Thrown) => CODES.find((c) => new RegExp(`\\b${c}\\b`).test(text(e.message)));

const NAME = String.raw`(?:async )?(?:new )?[\w$.#<>]+(?: \[as [\w$.]+\])?`;
const PLACE = String.raw`(?:<anonymous>|(?:[\w@.:/+$~%-]+\.[cm]?[jt]sx?|(?:cloudflare|node)[\w:/.-]*)(?:[?#][^\s()]*)?:\d+:\d+)`;
const FRAME = new RegExp(`^ {4}at (?:${NAME} \\(${PLACE}\\)|(?:async )?${PLACE})$`);

/**
 * The lines of a stack that say where, without what comes after a `?` in an address. A stack starts with the message
 * as it was when the error was made, which may have lines that look like places. So if it doesn't start with the
 * message the error has now, the two can't be told apart and nothing is kept. Code here must not shorten the message
 * of an error it caught, since the rest would then count as part of the stack.
 */
function framesOf(e: Thrown): string[] {
  const stack = text(e.stack);
  const message = text(e.message);
  const name = /^[\w$.]*(?: \[\w+\])?/.exec(stack)![0];
  const head = name + (message ? `: ${message}` : "");
  if (!stack.startsWith(`${head}\n`)) return [];
  return stack
    .slice(head.length + 1)
    .split("\n")
    .filter((line) => FRAME.test(line) && !line.includes(".guarded ("))
    .map((line) => line.replace(/[?#][^\s()]*(?=:\d+:\d+\)?$)/, ""));
}

// Ten by default, and throwSafely below puts a line of its own between the others.
Error.stackTraceLimit = 25;

const cleaned = new WeakSet<object>();

/**
 * An error that is safe to log, or to throw on where Cloudflare logs what nobody catches. It says the same about
 * the kind, the code and the place, and nothing else of the original is reachable from it. Never throws. An error of
 * the platform with nothing to hide comes back as it is, so an alarm that failed because of the platform is still
 * seen as such.
 */
export function safeError(thrown: unknown): Error {
  try {
    if (!isError(thrown)) return finish("Error", LEFT_OUT, []);
    if (cleaned.has(thrown)) return thrown as unknown as Error;
    const message = text(thrown.message);
    const known = KNOWN_TEXTS.has(message) || KNOWN_SHAPES.some((s) => s.test(message));
    const { cause } = thrown;
    const facts = [
      codeOf(thrown) ?? (isError(cause) ? codeOf(cause) : undefined),
      isError(cause) ? `caused by ${kindOf(cause)}` : undefined,
      ...FLAGS.filter((f) => thrown[f] === true),
    ].filter(Boolean);
    const frames = framesOf(thrown);
    if (
      known &&
      thrown.stack === `${text(thrown.name)}: ${[message, ...frames].join("\n")}` &&
      kindOf(thrown) === thrown.name &&
      Reflect.ownKeys(thrown).every((k) => isPlain(thrown, k))
    )
      return thrown as unknown as Error;
    const said = known ? message : LEFT_OUT;
    return finish(kindOf(thrown), facts.length ? `${said} (${facts.join(", ")})` : said, frames);
  } catch {
    return finish("Error", LEFT_OUT, []);
  }
}

function finish(kind: string, message: string, frames: string[]): Error {
  // Made without a place of its own when there is none to give: this file is never where it happened.
  const e = new Error(message);
  Object.defineProperty(e, "name", { value: kind, configurable: true, writable: true });
  e.stack = [`${kind}: ${message}`, ...frames].join("\n");
  cleaned.add(e);
  return e;
}

/**
 * For a Durable Object's class: what any of its methods throws leaves it as a safe error. Cloudflare logs the
 * message of an error that leaves an object (a call, an alarm, a socket message, work in the background), also when
 * the Worker that called it catches it. The error is still thrown, so an alarm tries again as before. Every method is
 * covered, since each one on the class can be called from outside. A constructor isn't, so it must only run
 * statements without values.
 */
export function throwSafely(cls: { prototype: object }): void {
  const fail = (e: unknown): never => {
    throw safeError(e);
  };
  const proto = cls.prototype;
  for (const [name, d] of Object.entries(Object.getOwnPropertyDescriptors(proto))) {
    if (name === "constructor" || typeof d.value !== "function") continue;
    const method = d.value as (...args: unknown[]) => unknown;
    Object.defineProperty(proto, name, {
      ...d,
      value: function guarded(this: unknown, ...args: unknown[]) {
        try {
          const result = method.apply(this, args);
          return result instanceof Promise ? result.catch(fail) : result;
        } catch (e) {
          return fail(e);
        }
      },
    });
  }
}
