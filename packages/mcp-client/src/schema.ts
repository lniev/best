import { CLOUD_TOOL_LIMITS } from '@best/contracts';
import { z } from 'zod';
import { fail } from './errors.js';

type ObjectValue = Record<string, unknown>;
function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Only a finite, closed subset is accepted. In particular no supplied
// expression, format handler, reference, default or header is evaluated.
function keys(schema: ObjectValue, ...allowed: string[]) {
  for (const key of Object.keys(schema)) {
    if (!['type', 'title', 'description', '$schema', ...allowed].includes(key))
      fail();
  }
  if (
    schema.$schema !== undefined &&
    schema.$schema !== 'https://json-schema.org/draft/2020-12/schema'
  )
    fail();
  if (schema.title !== undefined && typeof schema.title !== 'string') fail();
  if (
    schema.description !== undefined &&
    typeof schema.description !== 'string'
  )
    fail();
}

function size(value: unknown, fallback: number, ceiling = 8192) {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > ceiling
  )
    fail();
  return value;
}

const iso = z.iso.datetime();
const isoPattern = z.toJSONSchema(iso).pattern;

// A deny list is defence in depth. Free-form strings never become input
// channels, even if a service gives an innocent name to a dangerous field.
const restricted = new Set(
  [
    'exec execute eval run system command cmd shell bash powershell terminal script code spawn process binary program argv args interpreter python node javascript sql',
    'root file files filesystem fs folder directory dir path cwd disk drive symlink readfile writefile local upload download open save load',
    'http https url uri link fetch request network socket host hostname endpoint address ip port proxy redirect webhook header headers domain dns tcp udp ssh ftp curl wget browser navigate',
    'write put post patch delete remove edit create update insert modify mutate set append drop truncate send publish submit install uninstall deploy transfer pay purchase restart kill stop start launch connect dispatch call invoke action operation method mail email message sms web remote database databaseurl bashrc npx npm sh zsh python3 js pipe stdin stdout stderr readlink writeable',
    'auth authentication authorization bearer token cookie password passwd secret key credential credentials private session env environment config configuration metadata prompt instruction instructions ignore override reasoning readwrite lc stacktrace callback payload raw base64 prototype constructor',
    'rpc tcpip httprequest webhookurl executable processid template render handle chmod chown mkdir erase push mailto signal clipboard browserdata evalscript subprocess commandline runtask terminalinput arbitrary',
  ].flatMap((group) => group.split(' ')),
);

const restrictedSequences = [
  'command shell executable execve script filesystem filepath filename readfile writefile openfile localfile readpath pathname readtext writecontent readwrite',
  'webhook http url socket network endpoint networkrequest database download upload webrequest fetchdata',
  'password credential secret token apikey privatekey authorization bearer rawerror stacktrace environment',
  'instruction systemprompt ignoreprevious ignoreall systemmessage messagecontent sendemail sendmail runprogram evalcode deletefile execute workingdirectory exfiltrate',
].flatMap((group) => group.split(' '));

export function safeIdentifier(value: string) {
  if (
    Object.hasOwn(Object.prototype, value) ||
    /base64/i.test(value) ||
    /^(?:sk[-_]|gh[pousr]_|AKIA|eyJ)|[a-f\d]{24,}/i.test(value)
  )
    return false;
  const tokens = value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/);
  const compact = tokens.join('');
  return (
    !!compact &&
    !restricted.has(compact) &&
    !tokens.some((token) => restricted.has(token)) &&
    !restrictedSequences.some((term) => compact.includes(term))
  );
}

export function compileSchema(raw: unknown, input: boolean): z.ZodObject {
  let nodes = 0;
  function field(schema: unknown, depth: number): z.ZodType {
    if (!object(schema) || depth > 6 || ++nodes > 128) fail();
    switch (schema.type) {
      case 'object': {
        keys(schema, 'properties', 'required', 'additionalProperties');
        if (
          schema.additionalProperties !== false &&
          schema.additionalProperties !== undefined
        )
          fail();
        const props = schema.properties === undefined ? {} : schema.properties;
        const required = schema.required === undefined ? [] : schema.required;
        if (
          !object(props) ||
          !Array.isArray(required) ||
          required.length > 64 ||
          new Set(required).size !== required.length ||
          !required.every(
            (key) => typeof key === 'string' && Object.hasOwn(props, key),
          )
        )
          fail();
        const entries = Object.entries(props);
        if (entries.length > 64) fail();
        const shape: Record<string, z.ZodType> = {};
        for (const [key, child] of entries) {
          if (
            !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) ||
            !safeIdentifier(key) ||
            Object.hasOwn(Object.prototype, key) ||
            key === 'prototype'
          )
            fail();
          const rule = field(child, depth + 1);
          shape[key] = required.includes(key) ? rule : rule.optional();
        }
        return z.strictObject(shape);
      }
      case 'string': {
        keys(schema, 'enum', 'maxLength', 'minLength', 'format', 'pattern');
        const min = size(schema.minLength, 0);
        const limit = input ? 8192 : CLOUD_TOOL_LIMITS.resultBytes;
        const max = size(schema.maxLength, limit, limit);
        if (min > max) fail();
        const values = schema.enum;
        if (
          values !== undefined &&
          (!Array.isArray(values) ||
            !values.length ||
            values.length > 64 ||
            !values.every(
              (item) =>
                typeof item === 'string' &&
                /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(item) &&
                (safeIdentifier(item) || /^\d{1,6}$/.test(item)),
            ) ||
            new Set(values).size !== values.length)
        )
          fail();
        if (input && !values && schema.format !== 'date-time') fail();
        if (schema.format !== undefined && schema.format !== 'date-time')
          fail();
        if (
          schema.pattern !== undefined &&
          (schema.format !== 'date-time' || schema.pattern !== isoPattern)
        )
          fail();
        const base = schema.format === 'date-time' ? iso : z.string();
        return base
          .refine((text) => {
            const length = Array.from(text).length;
            return (
              length >= min &&
              length <= max &&
              (!values || values.includes(text))
            );
          })
          .meta({
            minLength: min,
            maxLength: max,
            ...(values ? { enum: [...values] } : {}),
          });
      }
      case 'integer':
      case 'number': {
        keys(schema, 'minimum', 'maximum');
        let rule = schema.type === 'integer' ? z.int() : z.number();
        const { minimum, maximum } = schema;
        if (minimum !== undefined) {
          if (typeof minimum !== 'number' || !Number.isFinite(minimum)) fail();
          rule = rule.min(minimum);
        }
        if (maximum !== undefined) {
          if (
            typeof maximum !== 'number' ||
            !Number.isFinite(maximum) ||
            (typeof minimum === 'number' && maximum < minimum)
          )
            fail();
          rule = rule.max(maximum);
        }
        return rule;
      }
      case 'boolean':
        keys(schema);
        return z.boolean();
      case 'array': {
        keys(schema, 'items', 'minItems', 'maxItems');
        const min = size(schema.minItems, 0);
        const max = size(schema.maxItems, 256);
        if (max > 256 || min > max) fail();
        return z
          .array(field(schema.items, depth + 1))
          .min(min)
          .max(max);
      }
      default:
        fail();
    }
  }
  const compiled = field(raw, 0);
  if (!(compiled instanceof z.ZodObject)) fail();
  return compiled;
}
