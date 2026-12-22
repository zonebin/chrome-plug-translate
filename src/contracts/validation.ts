export type ValidationIssueCode =
  | "expected_type"
  | "missing_field"
  | "unknown_field"
  | "invalid_value"
  | "too_small"
  | "too_large"
  | "invalid_format"
  | "invalid_json"
  | "invalid_utf8";

export interface ValidationIssue {
  readonly path: string;
  readonly code: ValidationIssueCode;
  readonly message: string;
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

export interface ValidationLimits {
  readonly maxDepth: number;
  readonly maxArrayLength: number;
  readonly maxObjectKeys: number;
  readonly maxStringLength: number;
  readonly maxBytes: number;
}

export const STRUCTURAL_VALIDATION_LIMITS: ValidationLimits = Object.freeze({
  maxDepth: 32,
  maxArrayLength: 10_000,
  maxObjectKeys: 128,
  maxStringLength: 262_144,
  maxBytes: 1_048_576,
});

type InternalContext = {
  readonly limits: ValidationLimits;
};

export interface Schema<T> {
  parse(
    value: unknown,
    path: string,
    depth: number,
    context: InternalContext,
  ): ValidationResult<T>;
}

export interface ValidationOptions {
  readonly limits?: Partial<ValidationLimits>;
}

export interface StringSchemaOptions {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: RegExp;
}

export interface NumberSchemaOptions {
  readonly min?: number;
  readonly max?: number;
  readonly integer?: boolean;
}

export interface ArraySchemaOptions {
  readonly minLength?: number;
  readonly maxLength?: number;
}

export interface ObjectSchemaOptions {
  readonly requireAtLeastOne?: boolean;
}

const hasOwn = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const success = <T>(value: T): ValidationResult<T> => ({ ok: true, value });

const failure = <T>(issue: ValidationIssue): ValidationResult<T> => ({
  ok: false,
  issues: [issue],
});

const formatPath = (path: string, key: string | number): string =>
  typeof key === "number" ? `${path}[${key}]` : `${path}.${key}`;

const addPath = (path: string, key: string | number): string =>
  path === "$" ? `$.${String(key)}` : formatPath(path, key);

const issueAt = (
  path: string,
  code: ValidationIssueCode,
  message: string,
): ValidationIssue => ({ path, code, message });

const mergeIssues = (issues: readonly ValidationIssue[]): ValidationResult<never> => ({
  ok: false,
  issues,
});

const checkDepth = (
  path: string,
  depth: number,
  context: InternalContext,
): ValidationResult<never> | null =>
  depth > context.limits.maxDepth
    ? failure(
        issueAt(
          path,
          "too_large",
          `Value exceeds maximum validation depth of ${context.limits.maxDepth}.`,
        ),
      )
    : null;

const withContext = (options?: ValidationOptions): InternalContext => ({
  limits: { ...STRUCTURAL_VALIDATION_LIMITS, ...options?.limits },
});

export const utf8ByteLength = (value: string): number =>
  new TextEncoder().encode(value).byteLength;

export const validate = <T>(
  schema: Schema<T>,
  value: unknown,
  options?: ValidationOptions,
): ValidationResult<T> =>
  schema.parse(value, "$", 0, withContext(options));

export const parseJson = <T>(
  schema: Schema<T>,
  source: string,
  options?: ValidationOptions,
): ValidationResult<T> => {
  const context = withContext(options);

  if (utf8ByteLength(source) > context.limits.maxBytes) {
    return failure(
      issueAt(
        "$",
        "too_large",
        `JSON payload exceeds maximum size of ${context.limits.maxBytes} bytes.`,
      ),
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(source) as unknown;
  } catch {
    return failure(issueAt("$", "invalid_json", "Payload is not valid JSON."));
  }

  return schema.parse(value, "$", 0, context);
};

export const string = (options: StringSchemaOptions = {}): Schema<string> => {
  const pattern = options.pattern
    ? new RegExp(options.pattern.source, options.pattern.flags)
    : undefined;

  return {
    parse(value, path, _depth, context) {
      if (typeof value !== "string") {
        return failure(issueAt(path, "expected_type", "Expected a string."));
      }

      if (value.length > context.limits.maxStringLength) {
        return failure(
          issueAt(
            path,
            "too_large",
            `String exceeds maximum length of ${context.limits.maxStringLength} characters.`,
          ),
        );
      }

      if (options.minLength !== undefined && value.length < options.minLength) {
        return failure(
          issueAt(
            path,
            "too_small",
            `String must contain at least ${options.minLength} characters.`,
          ),
        );
      }

      if (options.maxLength !== undefined && value.length > options.maxLength) {
        return failure(
          issueAt(
            path,
            "too_large",
            `String must contain at most ${options.maxLength} characters.`,
          ),
        );
      }

      if (pattern) {
        pattern.lastIndex = 0;
        if (!pattern.test(value)) {
          return failure(
            issueAt(path, "invalid_format", "String does not match the required format."),
          );
        }
      }

      return success(value);
    },
  };
};

export const boolean = (): Schema<boolean> => ({
  parse(value, path) {
    return typeof value === "boolean"
      ? success(value)
      : failure(issueAt(path, "expected_type", "Expected a boolean."));
  },
});

export const number = (options: NumberSchemaOptions = {}): Schema<number> => ({
  parse(value, path) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return failure(issueAt(path, "expected_type", "Expected a finite number."));
    }

    if (options.integer && !Number.isSafeInteger(value)) {
      return failure(issueAt(path, "invalid_value", "Expected a safe integer."));
    }

    if (options.min !== undefined && value < options.min) {
      return failure(
        issueAt(path, "too_small", `Number must be at least ${options.min}.`),
      );
    }

    if (options.max !== undefined && value > options.max) {
      return failure(
        issueAt(path, "too_large", `Number must be at most ${options.max}.`),
      );
    }

    return success(value);
  },
});

export const literal = <const T extends string | number | boolean | null>(
  expected: T,
): Schema<T> => ({
  parse(value, path) {
    return value === expected
      ? success(expected)
      : failure(
          issueAt(path, "invalid_value", `Expected the literal value ${String(expected)}.`),
        );
  },
});

export const enumValue = <const Values extends readonly string[]>(
  values: Values,
): Schema<Values[number]> => {
  const allowed = new Set<string>(values);

  return {
    parse(value, path) {
      return typeof value === "string" && allowed.has(value)
        ? success(value as Values[number])
        : failure(
            issueAt(
              path,
              "invalid_value",
              `Expected one of: ${values.join(", ")}.`,
            ),
          );
    },
  };
};

export const optional = <T>(schema: Schema<T>): Schema<T | undefined> => ({
  parse(value, path, depth, context) {
    if (value === undefined) {
      return success(undefined);
    }
    return schema.parse(value, path, depth, context);
  },
});

export const nullable = <T>(schema: Schema<T>): Schema<T | null> => ({
  parse(value, path, depth, context) {
    if (value === null) {
      return success(null);
    }
    return schema.parse(value, path, depth, context);
  },
});

export const array = <T>(
  item: Schema<T>,
  options: ArraySchemaOptions = {},
): Schema<readonly T[]> => ({
  parse(value, path, depth, context) {
    const depthIssue = checkDepth(path, depth, context);
    if (depthIssue) {
      return depthIssue;
    }

    if (!Array.isArray(value)) {
      return failure(issueAt(path, "expected_type", "Expected an array."));
    }

    const maximum = Math.min(
      options.maxLength ?? context.limits.maxArrayLength,
      context.limits.maxArrayLength,
    );
    if (value.length > maximum) {
      return failure(
        issueAt(
          path,
          "too_large",
          `Array must contain at most ${maximum} items.`,
        ),
      );
    }

    if (options.minLength !== undefined && value.length < options.minLength) {
      return failure(
        issueAt(
          path,
          "too_small",
          `Array must contain at least ${options.minLength} items.`,
        ),
      );
    }

    const parsed: T[] = [];
    const issues: ValidationIssue[] = [];
    for (const [index, itemValue] of value.entries()) {
      const result = item.parse(itemValue, addPath(path, index), depth + 1, context);
      if (result.ok) {
        parsed.push(result.value);
      } else {
        issues.push(...result.issues);
      }
    }

    return issues.length > 0 ? mergeIssues(issues) : success(parsed);
  },
});

type InferSchema<S extends Schema<unknown>> =
  S extends Schema<infer T> ? T : never;

export type Infer<S extends Schema<unknown>> = InferSchema<S>;

type RequiredKeys<Shape extends Record<string, Schema<unknown>>> = {
  [Key in keyof Shape]: undefined extends InferSchema<Shape[Key]> ? never : Key;
}[keyof Shape];

type OptionalKeys<Shape extends Record<string, Schema<unknown>>> = Exclude<
  keyof Shape,
  RequiredKeys<Shape>
>;

type InferObject<Shape extends Record<string, Schema<unknown>>> = {
  [Key in RequiredKeys<Shape>]: InferSchema<Shape[Key]>;
} & {
  [Key in OptionalKeys<Shape>]?: Exclude<InferSchema<Shape[Key]>, undefined>;
};

export const object = <
  const Shape extends Record<string, Schema<unknown>>,
>(
  shape: Shape,
  options: ObjectSchemaOptions = {},
): Schema<InferObject<Shape>> => {
  const allowedKeys = new Set(Object.keys(shape));

  return {
    parse(value, path, depth, context) {
      const depthIssue = checkDepth(path, depth, context);
      if (depthIssue) {
        return depthIssue;
      }

      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return failure(issueAt(path, "expected_type", "Expected an object."));
      }

      const keys = Object.keys(value);
      if (keys.length > context.limits.maxObjectKeys) {
        return failure(
          issueAt(
            path,
            "too_large",
            `Object must contain at most ${context.limits.maxObjectKeys} keys.`,
          ),
        );
      }

      const issues: ValidationIssue[] = [];
      const output: Record<string, unknown> = {};
      let definedCount = 0;
      let invalidAllowedFieldCount = 0;

      for (const key of keys) {
        if (!allowedKeys.has(key)) {
          issues.push(
            issueAt(addPath(path, key), "unknown_field", "Unknown field is not allowed."),
          );
        }
      }

      for (const [key, fieldSchema] of Object.entries(shape)) {
        const fieldPath = addPath(path, key);
        if (!hasOwn(value, key)) {
          const probe = fieldSchema.parse(undefined, fieldPath, depth + 1, context);
          if (probe.ok) {
            continue;
          }
          issues.push(issueAt(fieldPath, "missing_field", "Required field is missing."));
          continue;
        }

        const fieldValue = (value as Record<string, unknown>)[key];
        const result = fieldSchema.parse(fieldValue, fieldPath, depth + 1, context);
        if (result.ok) {
          if (result.value !== undefined) {
            output[key] = result.value;
            definedCount += 1;
          }
        } else {
          invalidAllowedFieldCount += 1;
          issues.push(...result.issues);
        }
      }

      if (
        options.requireAtLeastOne &&
        definedCount === 0 &&
        invalidAllowedFieldCount === 0
      ) {
        issues.push(
          issueAt(path, "too_small", "Object must contain at least one allowed field."),
        );
      }

      return issues.length > 0
        ? mergeIssues(issues)
        : success(output as InferObject<Shape>);
    },
  };
};

export const union = <const Schemas extends readonly Schema<unknown>[]>(
  schemas: Schemas,
): Schema<InferSchema<Schemas[number]>> => ({
  parse(value, path, depth, context) {
    const issues: ValidationIssue[] = [];
    for (const schema of schemas) {
      const result = schema.parse(value, path, depth, context);
      if (result.ok) {
        return result as ValidationResult<InferSchema<Schemas[number]>>;
      }
      issues.push(...result.issues);
    }
    return mergeIssues(issues);
  },
});

export const refine = <T>(
  schema: Schema<T>,
  predicate: (value: T) => boolean,
  message: string,
): Schema<T> => ({
  parse(value, path, depth, context) {
    const result = schema.parse(value, path, depth, context);
    if (!result.ok || predicate(result.value)) {
      return result;
    }
    return failure(issueAt(path, "invalid_value", message));
  },
});

export const jsonByteLength = (
  value: unknown,
  options?: ValidationOptions,
): ValidationResult<number> => {
  const context = withContext(options);
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return failure(issueAt("$", "invalid_json", "Value cannot be serialized as JSON."));
  }

  if (serialized === undefined) {
    return failure(issueAt("$", "invalid_json", "Value cannot be serialized as JSON."));
  }

  const bytes = utf8ByteLength(serialized);
  if (bytes > context.limits.maxBytes) {
    return failure(
      issueAt(
        "$",
        "too_large",
        `JSON payload exceeds maximum size of ${context.limits.maxBytes} bytes.`,
      ),
    );
  }

  return success(bytes);
};
