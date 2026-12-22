import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024

export const ALLOWED_ATTACHMENT_EXTS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'svg',
  'ico',
  'tif',
  'tiff',
  'avif',
  'heic',
  'heif',
  'txt',
  'md',
  'markdown',
  'pdf',
  'json',
  'csv',
  'tsv',
  'xml',
  'yaml',
  'yml',
  'html',
  'htm',
  'log',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'rtf',
  'zip'
])

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
  'text/csv': 'csv',
  'application/xml': 'xml',
  'text/xml': 'xml',
  'application/yaml': 'yaml',
  'text/yaml': 'yaml',
  'text/html': 'html',
  'application/zip': 'zip'
}

const SENSITIVE_NAME_PATTERNS: readonly RegExp[] = [
  /^\.env($|\.)/i,
  /^\.credentials/i,
  /^credentials?(\.|$)/i,
  /^secrets?(\.|$)/i,
  /^auth\.json$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /\.(pem|key|p12|pfx|keystore)$/i,
  /(^|[\\/_.-])(api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key)([\\/_.-]|$)/i
]

const SENSITIVE_PATH_SEGMENTS: readonly string[] = [
  '/.ssh/',
  '/.gnupg/',
  '/.aws/',
  '/.azure/',
  '/.kube/',
  '/.claude/',
  '/.codex/',
  '/.dsh/',
  '/.gemini/',
  '/.pi/'
]

export type AttachmentKind = 'image' | 'file'

export type MaterializedAttachment =
  | {
      status: 'ok'
      kind: AttachmentKind
      absPath: string
      sha256: string
      bytes: number
      exists: true
      deduped: boolean
      sourceType: 'data-url' | 'local-path'
      label: string
    }
  | {
      status: 'blocked' | 'oversized' | 'missing'
      kind: AttachmentKind
      reason: string
      exists: false
      label: string
    }

export type AttachmentInput = {
  kind: AttachmentKind
  path?: string
  url?: string
  alt?: string
}

export type MaterializeAttachmentOptions = {
  attachmentRoot: string
  sessionId: string
  /** Optional allowlist of directory roots for local file paths. */
  allowedRoots?: readonly string[]
  /** Override byte cap for testing. Defaults to 5 MB. */
  maxBytes?: number
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.slice(0, 64) || fallback
}

function hasTraversalSegment(rawPath: string): boolean {
  const parts = rawPath.split(/[\\/]/)
  return parts.some((part) => part === '..')
}

function isSensitivePath(rawPath: string): boolean {
  const normalized = `/${rawPath.replaceAll('\\', '/').toLowerCase()}/`
  if (SENSITIVE_PATH_SEGMENTS.some((seg) => normalized.includes(seg))) {
    return true
  }
  const name = basename(rawPath)
  return SENSITIVE_NAME_PATTERNS.some((re) => re.test(name))
}

function isInsideRoot(targetReal: string, rootPath: string): boolean {
  const rootReal = realpathSync(rootPath)
  const sep = process.platform === 'win32' ? '\\' : '/'
  const lhs = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal
  const rhs = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal
  return lhs === rhs || lhs.startsWith(rhs.endsWith(sep) ? rhs : `${rhs}${sep}`)
}

function parseDataUrl(url: string): { mime: string; data: Buffer } | { error: string } {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/is.exec(url.trim())
  if (!match) {
    return { error: 'malformed data URL' }
  }
  const mime = (match[1] ?? 'application/octet-stream').trim().toLowerCase()
  const isBase64 = Boolean(match[2])
  const payload = match[3] ?? ''
  if (!isBase64) {
    return { mime, data: Buffer.from(decodeURIComponent(payload), 'utf8') }
  }
  return { mime, data: Buffer.from(payload, 'base64') }
}

function extensionFromInput(label: string, mime?: string): string {
  if (mime && MIME_TO_EXT[mime]) {
    return MIME_TO_EXT[mime]
  }
  const ext = extname(label).replace(/^\./, '').toLowerCase()
  return ext
}

export function materializeAttachment(
  input: AttachmentInput,
  options: MaterializeAttachmentOptions
): MaterializedAttachment {
  const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_BYTES
  const label = input.alt?.trim() || (input.path ? basename(input.path) : input.kind)

  if (input.url && /^\s*data:/i.test(input.url)) {
    // Reject oversized raw base64 payloads before decoding when possible.
    const estimatedBytes = Math.floor((input.url.length * 3) / 4)
    if (estimatedBytes > maxBytes + 4096) {
      return {
        status: 'oversized',
        kind: input.kind,
        reason: `inline data URL exceeds ${maxBytes} byte limit`,
        exists: false,
        label
      }
    }
    const parsed = parseDataUrl(input.url)
    if ('error' in parsed) {
      return {
        status: 'blocked',
        kind: input.kind,
        reason: parsed.error,
        exists: false,
        label
      }
    }
    if (parsed.data.length > maxBytes) {
      return {
        status: 'oversized',
        kind: input.kind,
        reason: `attachment size ${parsed.data.length} exceeds ${maxBytes} byte limit`,
        exists: false,
        label
      }
    }
    const ext = extensionFromInput(label, parsed.mime)
    if (!ext || !ALLOWED_ATTACHMENT_EXTS.has(ext)) {
      return {
        status: 'blocked',
        kind: input.kind,
        reason: `disallowed attachment extension: ${ext || '(none)'}`,
        exists: false,
        label
      }
    }
    const digest = sha256Hex(parsed.data)
    const safeSession = sanitizeSegment(options.sessionId, 'session')
    const baseRaw = label.includes('.') ? label.slice(0, label.lastIndexOf('.')) : label
    const safeBase = sanitizeSegment(baseRaw, input.kind)
    const targetDir = join(resolve(options.attachmentRoot), safeSession)
    mkdirSync(targetDir, { recursive: true })
    const fileName = `${digest.slice(0, 12)}-${safeBase}.${ext}`
    const absPath = join(targetDir, fileName)
    let deduped = false
    if (existsSync(absPath)) {
      const existing = readFileSync(absPath)
      if (sha256Hex(existing) === digest) {
        deduped = true
      } else {
        writeFileSync(absPath, parsed.data)
      }
    } else {
      writeFileSync(absPath, parsed.data)
    }
    return {
      status: 'ok',
      kind: input.kind,
      absPath: realpathSync(absPath),
      sha256: digest,
      bytes: parsed.data.length,
      exists: true,
      deduped,
      sourceType: 'data-url',
      label
    }
  }

  if (input.path) {
    const rawPath = input.path.trim()
    if (!rawPath) {
      return {
        status: 'missing',
        kind: input.kind,
        reason: 'empty attachment path',
        exists: false,
        label
      }
    }
    if (hasTraversalSegment(rawPath)) {
      return {
        status: 'blocked',
        kind: input.kind,
        reason: 'path traversal segment (..) is forbidden',
        exists: false,
        label
      }
    }
    if (isSensitivePath(rawPath)) {
      return {
        status: 'blocked',
        kind: input.kind,
        reason: 'credential or sensitive agent path is forbidden',
        exists: false,
        label
      }
    }
    if (!isAbsolute(rawPath)) {
      return {
        status: 'blocked',
        kind: input.kind,
        reason: 'attachment path must be absolute',
        exists: false,
        label
      }
    }
    const ext = extname(rawPath).replace(/^\./, '').toLowerCase()
    if (!ext || !ALLOWED_ATTACHMENT_EXTS.has(ext)) {
      return {
        status: 'blocked',
        kind: input.kind,
        reason: `disallowed attachment extension: ${ext || '(none)'}`,
        exists: false,
        label
      }
    }
    if (!existsSync(rawPath)) {
      return {
        status: 'missing',
        kind: input.kind,
        reason: `file does not exist: ${rawPath}`,
        exists: false,
        label
      }
    }
    const lst = lstatSync(rawPath)
    if (lst.isSymbolicLink()) {
      const targetReal = realpathSync(rawPath)
      if (isSensitivePath(targetReal)) {
        return {
          status: 'blocked',
          kind: input.kind,
          reason: 'symlink target resolves to a sensitive path',
          exists: false,
          label
        }
      }
      if (
        options.allowedRoots &&
        options.allowedRoots.length > 0 &&
        !options.allowedRoots.some((root) => existsSync(root) && isInsideRoot(targetReal, root))
      ) {
        return {
          status: 'blocked',
          kind: input.kind,
          reason: 'symlink target escapes allowed attachment roots',
          exists: false,
          label
        }
      }
    }
    const real = realpathSync(rawPath)
    if (
      options.allowedRoots &&
      options.allowedRoots.length > 0 &&
      !options.allowedRoots.some((root) => existsSync(root) && isInsideRoot(real, root))
    ) {
      return {
        status: 'blocked',
        kind: input.kind,
        reason: 'attachment path is outside allowed roots',
        exists: false,
        label
      }
    }
    const stat = lstatSync(real)
    if (!stat.isFile()) {
      return {
        status: 'blocked',
        kind: input.kind,
        reason: 'attachment path is not a regular file',
        exists: false,
        label
      }
    }
    if (stat.size > maxBytes) {
      return {
        status: 'oversized',
        kind: input.kind,
        reason: `file size ${stat.size} exceeds ${maxBytes} byte limit`,
        exists: false,
        label
      }
    }
    const data = readFileSync(real)
    return {
      status: 'ok',
      kind: input.kind,
      absPath: real,
      sha256: sha256Hex(data),
      bytes: data.length,
      exists: true,
      deduped: false,
      sourceType: 'local-path',
      label: basename(real)
    }
  }

  return {
    status: 'missing',
    kind: input.kind,
    reason: 'no local path or inline data URL supplied',
    exists: false,
    label
  }
}

export function verifyAttachmentOnDisk(absPath: string, expectedSha256: string): boolean {
  try {
    if (!existsSync(absPath)) {
      return false
    }
    const data = readFileSync(absPath)
    return sha256Hex(data) === expectedSha256
  } catch {
    return false
  }
}
