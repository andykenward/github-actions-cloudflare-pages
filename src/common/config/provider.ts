import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'

/**
 * Resolves `Config` paths against the `INPUT_*` environment variables that the
 * GitHub Actions runner sets, matching `@actions/core` `getInput` exactly:
 *
 * ```
 * INPUT_ + name.replace(/ /g, '_').toUpperCase()
 * ```
 *
 * Only spaces become underscores — hyphens are preserved, so `keep-latest`
 * resolves `INPUT_KEEP-LATEST`. `ConfigProvider.constantCase` cannot be used
 * here: it strips non-alphanumerics and would look up `INPUT_KEEP_LATEST`,
 * which the runner never sets.
 *
 * Built from `fromEnvRecord(process.env)` rather than the default provider.
 * The default is a `Context.Reference` whose `defaultValue` snapshots
 * `process.env` once and is then cached on the reference forever, so it cannot
 * see `vi.stubEnv` changes between tests. `fromEnvRecord` reads a value from
 * the record on every lookup (only its index of child keys, used for list and
 * record configs, is built once).
 *
 * Empty and whitespace-only values are treated as missing, which reproduces
 * `getInput(..., {required: true})` throwing on an empty input and the
 * `|| undefined` idiom used for optional inputs. A blank one is missing too,
 * stricter than `getInput` (which checks before it trims, and returns `''`):
 * the provider default covers only `''`, so a blank value would reach the
 * schema, trim to `''`, and pass — a project name of `''`, say, or a token of
 * spaces.
 */
const environment = ConfigProvider.fromEnvRecord(process.env)

export const actionInputProvider: ConfigProvider.ConfigProvider =
  ConfigProvider.make(path =>
    environment
      .load(path)
      .pipe(
        Effect.map(node =>
          node?._tag === 'Value' && node.value.trim() === '' ? undefined : node
        )
      )
  ).pipe(
    ConfigProvider.mapInput((path: ReadonlyArray<string | number>) =>
      path.map(segment =>
        Predicate.isNumber(segment)
          ? segment
          : segment.replaceAll(' ', '_').toUpperCase()
      )
    ),
    ConfigProvider.nested('INPUT')
  )

/**
 * Parses `config` against the action inputs each time the effect runs.
 *
 * `config.parse(provider)` reads the environment when it is *called* and
 * returns an already-resolved Effect, so calling it at module scope — e.g. as
 * a layer's effect — would capture the env at import time.
 */
export const readInputs = <A>(
  config: Config.Config<A>
): Effect.Effect<A, Config.ConfigError> =>
  Effect.suspend(() => config.parse(actionInputProvider))

/**
 * A required string input. `Schema.Trim` reproduces `getInput`'s default
 * whitespace trimming; absent, empty and whitespace-only inputs all fail as
 * missing.
 */
export const input = (key: string): Config.Config<string> =>
  Config.schema(Schema.Trim, key)

/**
 * An optional string input: `undefined` when absent, empty or only whitespace
 * (which trims to empty, as `getInput(...) || undefined` did). `undefined` is
 * the meaningful absent value — callers treat it as "not supplied" — and
 * `unicorn/no-null` rules out the alternative.
 */
export const optionalInput = (key: string): Config.Config<string | undefined> =>
  input(key).pipe(
    Config.map(value => value || undefined),
    // oxlint-disable-next-line unicorn/no-useless-undefined
    Config.withDefault(undefined)
  )

const BooleanLiteral = Schema.Literals([
  'true',
  'True',
  'TRUE',
  'false',
  'False',
  'FALSE'
])
type BooleanLiteral = typeof BooleanLiteral.Type

/**
 * A boolean input, accepting exactly what `getBooleanInput` does: `true` or
 * `false` in any of the YAML 1.2 core schema spellings, after trimming. An
 * absent or empty input is missing — pair it with `Config.withDefault`.
 */
export const BooleanInput = Schema.Trim.pipe(
  Schema.decodeTo(BooleanLiteral),
  Schema.decodeTo(
    Schema.Boolean,
    SchemaTransformation.transform({
      decode: (value: BooleanLiteral) => value.toLowerCase() === 'true',
      encode: (value: boolean): BooleanLiteral => (value ? 'true' : 'false')
    })
  )
)
