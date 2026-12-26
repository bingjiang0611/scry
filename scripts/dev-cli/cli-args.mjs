import { DevCliError, resolveCallerPath } from './protocol.mjs'
import { assertWritableTarget } from './registry.mjs'

/** @typedef {{type: 'string'|'integer'|'boolean'|'json', description: string, key?: string, default?: string|number|boolean,
 * enum?: readonly string[], minimum?: number, maximum?: number, repeat?: boolean, optional?: boolean, required?: boolean,
 * path?: boolean, stdin?: boolean, shape?: 'array'|'object', literal?: string, invert?: boolean, rest?: boolean}} Field */
/** @typedef {{signal?: AbortSignal, emit?: (type: 'event'|'warning', payload: unknown) => void, deadline?: (ms: number) => void}} Context */
/** @typedef {(options: {repoRoot: string, [key: string]: any}, context: Context) => unknown} Handler */
/** @typedef {{description: string, children?: Record<string, Command>, run?: Handler, args?: Record<string, Field>, options?: Record<string, Field>, stream?: true|'stream'|'follow', isolatedOnly?: boolean}} Command */

/** @param {string} description @param {Partial<Field>} [options] @returns {Field} */
export const str = (description, options) => ({ type: 'string', description, ...options })
/** @param {string} description @param {Partial<Field>} [options] @returns {Field} */
export const int = (description, options) => ({ type: 'integer', description, minimum: 0, ...options })
/** @param {string} description @param {boolean} [value] @returns {Field} */
export const flag = (description, value = false) => ({ type: 'boolean', description, default: value })
/** @param {string} description @param {Partial<Field>} [options] @returns {Field} */
export const path = (description, options) => str(description, { path: true, ...options })
/** @param {string} description @param {Partial<Field>} [options] @returns {Field} */
export const json = (description, options) => ({ type: 'json', description, ...options })
/** @param {string} description @param {readonly string[]} choices @param {string} [value] */
export const oneOf = (description, choices, value) => str(description, { enum: choices, default: value })
/** @param {string} description @param {Record<string, Command>} children @returns {Command} */
export const group = (description, children) => ({ description, children })
/** @param {string} description @param {Handler} run @param {Record<string, Field>} [args]
 * @param {Record<string, Field>} [options] @param {Command['stream']} [stream] @returns {Command} */
export const cmd = (description, run, args = {}, options = {}, stream) => ({ description, run, args, options, stream })

const globalOptions = {
  json: /** @type {Field} */ ({ type: 'boolean', description: 'Emit one JSON envelope' }),
  jsonl: /** @type {Field} */ ({ type: 'boolean', description: 'Emit NDJSON frames' }),
  help: /** @type {Field} */ ({ type: 'boolean', description: 'Show help at the selected command level' })
}

/** @param {string} name @param {Field} field */
const keyFor = (name, field) => field.key ?? name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
/** @param {string} message @param {string} [code] */
const invalid = (message, code = 'invalid_arguments') => new DevCliError(message, { code, hint: 'Run scry-dev --help.' })

/** @param {Command} node @param {string} name */
export const childCommand = (node, name) => Object.hasOwn(node.children ?? {}, name) ? node.children[name] : undefined

/** Recognize output mode even if the rest of the invocation is invalid. @param {string[]} argv */
export function outputMode(argv) {
  const end = argv.indexOf('--')
  const flags = end === -1 ? argv : argv.slice(0, end)
  return { json: flags.includes('--json'), jsonl: flags.includes('--jsonl') }
}

/** @param {string} value @param {Field} field @param {string} name @param {string} cwd */
function convert(value, field, name, cwd) {
  if (field.type === 'integer') {
    const number = Number(value)
    if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(number) || number < (field.minimum ?? -Infinity) || number > (field.maximum ?? Infinity)) {
      throw invalid(`${name} requires an integer${field.minimum === undefined ? '' : ` >= ${field.minimum}`}${field.maximum === undefined ? '' : ` and <= ${field.maximum}`}`)
    }
    return number
  }
  if (field.enum && !field.enum.includes(value)) throw invalid(`${name} must be one of: ${field.enum.join(', ')}`)
  if (field.type === 'json' && value !== field.literal) {
    let parsed
    try { parsed = JSON.parse(value) } catch { throw invalid(`${name} requires valid JSON`) }
    if ((field.shape === 'object' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) ||
        (field.shape === 'array' && !Array.isArray(parsed))) throw invalid(`${name} requires a JSON ${field.shape}`)
    return parsed
  }
  return field.path && !(field.stdin && value === '-') ? resolveCallerPath(value, cwd) : value
}

/** @param {Command} root @param {string[]} argv @param {string} callerCwd
 * @param {(command: string, node: Command | undefined, options: Record<string, unknown>) => void} [onCommand] */
export function parseCommand(root, argv, callerCwd, onCommand = () => {}) {
  let node = root
  const names = []
  const values = []
  const seen = new Set()
  const options = Object.create(null)
  let help = false
  let literal = false
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!literal && token === '--') { literal = true; continue }
    if (!literal && ['--json', '--jsonl', '--help', '-h'].includes(token)) {
      if (token === '--help' || token === '-h') help = true
      continue
    }
    if (!literal && token.startsWith('-') && token !== '-') {
      const equals = token.indexOf('=')
      const name = token.slice(2, equals === -1 ? undefined : equals)
      const negative = name.startsWith('no-')
      const fieldName = negative ? name.slice(3) : name
      const field = token.startsWith('--') && Object.hasOwn(node.options ?? {}, fieldName) ? node.options[fieldName] : undefined
      if (!field || (negative && field.type !== 'boolean')) throw invalid(`Unknown option: ${token.split('=')[0]}`, 'unknown_option')
      const key = keyFor(fieldName, field)
      if (!field.repeat && seen.has(fieldName)) throw invalid(`Option --${fieldName} may only be specified once`)
      seen.add(fieldName)
      if (field.type === 'boolean') {
        if (equals !== -1) throw invalid(`Use --${fieldName} or --no-${fieldName} without a value`)
        options[key] = field.invert ? negative : !negative
        onCommand(names.join(' '), node, options)
      } else {
        const next = equals === -1 ? argv[++i] : token.slice(equals + 1)
        if (next === undefined || (equals === -1 && /^--/.test(next))) throw invalid(`Option --${fieldName} requires a value`)
        const value = convert(next, field, `--${fieldName}`, callerCwd)
        if (field.repeat) (options[key] ??= []).push(value)
        else options[key] = value
      }
    } else if (node.children) {
      names.push(token)
      const child = childCommand(node, token)
      onCommand(names.join(' '), child, options)
      if (!child) throw invalid(`Unknown command: ${names.join(' ')}`, 'unknown_command')
      node = child
    } else values.push(token)
  }
  const command = names.join(' ')
  if (help || (!argv.length || !command) || node.children) return { command, node, help: true, options }
  for (const [name, field] of Object.entries(node.options)) {
    if (seen.has(name)) continue
    if (field.required) throw invalid(`Missing option --${name}`)
    if (field.default !== undefined) options[keyFor(name, field)] = field.invert ? !field.default : field.default
  }
  if (node.isolatedOnly && options.targetReal) assertWritableTarget(callerCwd, { targetReal: true })
  const args = Object.entries(node.args)
  for (let i = 0; i < args.length; i++) {
    const [name, field] = args[i]
    const requiredAfter = args.slice(i + 1).filter(([, arg]) => !arg.optional).length
    if (field.optional && values.length <= requiredAfter) continue
    if (!values.length) throw invalid(`Missing argument <${name}>`)
    const value = field.rest ? values.splice(0).join(' ') : values.shift()
    options[keyFor(name, field)] = convert(value, field, `<${name}>`, callerCwd)
  }
  if (values.length) throw invalid('Too many positional arguments')
  return { command, node, help: false, options }
}

/** @param {Command} node @param {string} command @param {Record<number, string>} exitCodes */
export function commandHelp(node, command, exitCodes) {
  const args = Object.entries(node.args ?? {}).map(([name, field]) => field.optional ? `[${name}]` : `<${name}>`)
  const lines = [`Usage: ${['scry-dev', command, ...(node.children ? ['<command>'] : args), '[options]'].filter(Boolean).join(' ')}`, '', node.description]
  if (node.children) lines.push('', 'Commands:', ...Object.entries(node.children).map(([name, child]) => `  ${name.padEnd(17)}${child.description}`))
  else if (args.length) lines.push('', 'Arguments:', ...Object.entries(node.args).map(([name, field]) => `  ${name.padEnd(17)}${field.description}`))
  lines.push('', 'Options:')
  for (const [name, field] of Object.entries({ ...globalOptions, ...node.options })) {
    const label = field.type === 'boolean' ? `--${name}${Object.hasOwn(globalOptions, name) ? '' : ` / --no-${name}`}` : `--${name} <${field.enum?.join('|') ?? field.type}>`
    lines.push(`  ${label.padEnd(38)} ${field.description}${field.default === undefined ? '' : ` (default: ${field.default})`}${field.repeat ? ' (repeatable)' : ''}${field.required ? ' (required)' : ''}`)
  }
  return [...lines, '', 'Exit codes:', ...Object.entries(exitCodes).map(([code, message]) => `  ${code}  ${message}`)].join('\n')
}

/** @param {Field} field */
function fieldSchema(field) {
  const { description, minimum, maximum, enum: choices, default: value, type, repeat, shape, literal, path, stdin } = field
  const schema = type === 'json' ? literal ? { anyOf: [{ type: shape }, { const: literal }] } : shape ? { type: shape } : {} : { type, minimum, maximum, enum: choices }
  return { ...(repeat ? { type: 'array', items: schema } : schema), description, default: value,
    ...(path ? { 'x-path-base': 'callerCwd' } : {}), ...(stdin ? { 'x-stdin-token': '-' } : {}), ...(type === 'json' ? { 'x-token-encoding': 'json' } : {}) }
}

/** @param {Command} node @returns {Record<string, unknown>} */
function schemaNode(node) {
  const options = { ...globalOptions, ...node.options }
  const properties = Object.fromEntries(Object.entries(options).map(([name, field]) => [name, fieldSchema(field)]))
  const required = Object.keys(options).filter(name => options[name].required)
  const optionSchema = { type: 'object', properties, additionalProperties: false, ...(required.length ? { required } : {}),
    not: { properties: { json: { const: true }, jsonl: { const: true } }, required: ['json', 'jsonl'] } }
  if (node.children) return { description: node.description, options: optionSchema,
    commands: Object.fromEntries(Object.entries(node.children).map(([name, child]) => [name, schemaNode(child)])) }
  const args = Object.entries(node.args)
  const variants = [[]]
  for (const [title, field] of args) {
    const item = { title, ...fieldSchema(field), ...(field.rest ? { 'x-join-remaining-tokens': true } : {}) }
    if (field.optional) variants.push(...variants.map(prefix => [...prefix, item]))
    else for (const prefix of variants) prefix.push(item)
  }
  const tuples = variants.map(prefix => ({ minItems: prefix.length, maxItems: prefix.length,
    ...(prefix.length ? { prefixItems: prefix } : {}) }))
  const positional = { type: 'array', ...(tuples.length === 1 ? tuples[0] : { anyOf: tuples }) }
  return { description: node.description, type: 'object', additionalProperties: false,
    properties: { args: positional, options: optionSchema }, required: ['args', 'options'], ...(node.stream ? { 'x-stream': node.stream } : {}) }
}

/** @param {Command} root @param {Record<number, string>} exitCodes @param {string} [command] */
export function commandSchema(root, exitCodes, command) {
  let node = root
  for (const name of command?.trim().split(/\s+/).filter(Boolean) ?? []) {
    node = childCommand(node, name)
    if (!node) throw invalid(`Unknown command: ${command}`, 'unknown_command')
  }
  return { $schema: 'https://json-schema.org/draft/2020-12/schema', title: ['scry-dev', command].filter(Boolean).join(' '),
    ...schemaNode(node), exitCodes }
}
