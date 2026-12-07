import {afterAll, afterEach, beforeAll, describe, expect, it} from 'vitest'

import {tokenize} from '../../../../scripts/check-examples.js'
import {assertEnvelope} from '../../../helpers/envelope.js'
import {http, json, startServer} from '../../../helpers/msw.js'
import {parse, providerHarness, type ProviderHarness} from '../../../helpers/provider-suite.js'

/**
 * `google drive list` and `google drive get` over msw. The Drive handler
 * serves a small folder tree keyed by the parent id in `q`, paging by
 * `pageSize` so the walk's resume token is exercised.
 */
const FILES = /\/drive\/v3\/files$/
const FOLDER = 'application/vnd.google-apps.folder'

type Item = {id: string; name: string; mimeType: string; modifiedTime?: string; size?: string; md5Checksum?: string; parents?: string[]; webViewLink?: string}
const file = (id: string, name: string, parent: string): Item => ({id, name, mimeType: 'application/pdf', modifiedTime: '2026-09-01T12:00:00.000Z', size: '1024', md5Checksum: `md5-${id}`, parents: [parent], webViewLink: `https://drive.google.com/file/d/${id}/view`})
const folder = (id: string, name: string, parent: string): Item => ({id, name, mimeType: FOLDER, parents: [parent]})

// root/ a.pdf, productions/ (b.pdf, 2026-09/ (c.pdf, d.pdf)), notes (Google Doc)
const TREE: Record<string, Item[]> = {
  root: [folder('f-prod', 'productions', 'root'), file('a', 'a.pdf', 'root'), {id: 'doc', name: 'notes', mimeType: 'application/vnd.google-apps.document', modifiedTime: '2026-09-02T00:00:00.000Z', parents: ['root'], webViewLink: 'https://docs.google.com/document/d/doc/edit'}],
  'f-prod': [folder('f-sep', '2026-09', 'f-prod'), file('b', 'b.pdf', 'f-prod')],
  'f-sep': [file('c', 'c.pdf', 'f-sep'), file('d', 'd.pdf', 'f-sep')],
}

const driveTree = () => http.get(FILES, ({request}) => {
  const url = new URL(request.url)
  const parent = /^'([^']+)' in parents/.exec(url.searchParams.get('q') ?? '')![1]
  const items = TREE[parent] ?? []
  const start = Number(url.searchParams.get('pageToken') ?? 0)
  const size = Number(url.searchParams.get('pageSize'))
  const end = start + size
  return json({files: items.slice(start, end), ...(end < items.length ? {nextPageToken: String(end)} : {})})
})

let h: ProviderHarness
const mock = startServer()

beforeAll(async () => {
  h = await providerHarness('google')
})
afterAll(async () => {
  mock.server.close()
  await h.close()
})
afterEach(async () => {
  mock.reset()
  await h.fresh()
})

const creds = () => h.setEnv({GW_ACCESS_TOKEN: 'gw-access'})

describe('P-google drive list', () => {
  it('lists the files directly in the folder, skipping folders and trashed files', async () => {
    creds()
    mock.server.use(driveTree())
    const out = await h.run('google:drive:list', ['--folder-id', 'root', '--json'])
    expect(out.code, out.stderr).toBe(0)
    const env = assertEnvelope<{files: Array<Record<string, unknown>>}>(parse(out))
    expect(env.result!.files.map((f) => f.id)).toEqual(['a', 'doc'])
    expect(env.result!.files[0]).toEqual({id: 'a', name: 'a.pdf', mimeType: 'application/pdf', modifiedTime: '2026-09-01T12:00:00.000Z', size: 1024, md5Checksum: 'md5-a', parents: ['root'], webViewLink: 'https://drive.google.com/file/d/a/view', folderPath: ''})
    expect(env.result!.files[1]).not.toHaveProperty('size')
    expect(env._context).toMatchObject({pagination: {returned: 2, hasMore: false, nextCommand: null}})
    const req = new URL(mock.seen[0].url)
    expect(req.searchParams.get('q')).toBe("'root' in parents and trashed = false")
    expect(req.searchParams.get('fields')).toContain('files(id,name,mimeType,modifiedTime,size,md5Checksum,parents,webViewLink')
    expect(mock.seen[0].headers.authorization).toBe('Bearer gw-access')
    expect(mock.seen).toHaveLength(1)
  })

  it('--recursive walks subfolders and gives each file its subfolder path', async () => {
    creds()
    mock.server.use(driveTree())
    const out = await h.run('google:drive:list', ['--folder-id', 'root', '--recursive', '--limit', '1000', '--json'])
    expect(out.code, out.stderr).toBe(0)
    const env = assertEnvelope<{files: Array<{id: string; folderPath: string}>}>(parse(out))
    expect(env.result!.files.map((f) => [f.id, f.folderPath])).toEqual([
      ['a', ''], ['doc', ''], ['b', 'productions'], ['c', 'productions/2026-09'], ['d', 'productions/2026-09'],
    ])
    expect(env._context).toMatchObject({pagination: {hasMore: false, nextCommand: null}})
  })

  it('pages with a resume token that continues the walk without gaps or repeats', async () => {
    creds()
    mock.server.use(driveTree())
    const ids: string[] = []
    let argv = ['--folder-id', 'root', '--recursive', '--limit', '2', '--json']
    for (let i = 0; i < 10; i++) {
      const env = assertEnvelope<{files: Array<{id: string}>}>(parse(await h.run('google:drive:list', argv)))
      expect(env.result!.files.length).toBeLessThanOrEqual(2)
      ids.push(...env.result!.files.map((f) => f.id))
      const {nextCommand} = env._context!.pagination as {nextCommand: string | null}
      if (!nextCommand) break
      const tokens = tokenize(nextCommand)
      expect(tokens.slice(0, 4)).toEqual(['aclif', 'google', 'drive', 'list'])
      expect(tokens).toContain('--recursive')
      argv = [...tokens.slice(4), '--json']
      await h.fresh()
    }
    expect(ids).toEqual(['a', 'doc', 'b', 'c', 'd'])
  })

  it('rejects a page token it did not issue', async () => {
    creds()
    const out = await h.run('google:drive:list', ['--folder-id', 'root', '--page-token', 'not-a-token', '--json'])
    expect(out.code).not.toBe(0)
    expect(mock.seen).toEqual([])
  })

  it('maps a 403 from Drive to INSUFFICIENT_ACCESS', async () => {
    creds()
    mock.server.use(http.get(FILES, () => json({error: {code: 403, message: 'Request had insufficient authentication scopes.'}}, {status: 403})))
    const out = await h.run('google:drive:list', ['--folder-id', 'root', '--json'])
    expect(out.code).not.toBe(0)
    expect(assertEnvelope(parse(out)).error).toMatchObject({code: 'INSUFFICIENT_ACCESS'})
  })
})

describe('P-google drive get', () => {
  it('returns one file\'s metadata with trashed', async () => {
    creds()
    mock.server.use(http.get(/\/drive\/v3\/files\/c$/, () => json({...file('c', 'c.pdf', 'f-sep'), trashed: false})))
    const out = await h.run('google:drive:get', ['--file-id', 'c', '--json'])
    expect(out.code, out.stderr).toBe(0)
    expect(assertEnvelope(parse(out)).result).toEqual({id: 'c', name: 'c.pdf', mimeType: 'application/pdf', modifiedTime: '2026-09-01T12:00:00.000Z', size: 1024, md5Checksum: 'md5-c', parents: ['f-sep'], webViewLink: 'https://drive.google.com/file/d/c/view', trashed: false})
    expect(new URL(mock.seen[0].url).searchParams.get('supportsAllDrives')).toBe('true')
  })

  it('maps a 404 to RESOURCE_NOT_FOUND', async () => {
    creds()
    mock.server.use(http.get(/\/drive\/v3\/files\/missing$/, () => json({error: {code: 404, message: 'File not found: missing.'}}, {status: 404})))
    const out = await h.run('google:drive:get', ['--file-id', 'missing', '--json'])
    expect(assertEnvelope(parse(out)).error).toMatchObject({code: 'RESOURCE_NOT_FOUND'})
  })
})

describe('P-google drive download', () => {
  const PDF = Buffer.from('%PDF-1.7 screen record')
  const meta = (item: Record<string, unknown>) =>
    http.get(/\/drive\/v3\/files\/[^/?]+$/, ({request}) =>
      new URL(request.url).searchParams.get('alt') === 'media'
        ? new Response(PDF, {headers: {'content-type': 'application/pdf'}})
        : json(item))
  const media = (body: BodyInit = PDF, type = 'application/pdf') =>
    http.get(/\/drive\/v3\/files\/[^/?]+$/, ({request}) =>
      new URL(request.url).searchParams.get('alt') === 'media'
        ? new Response(body, {headers: {'content-type': type}})
        : json(file('c', 'c.pdf', 'f-sep')))

  it('returns the bytes of a binary file as base64, in the download shape', async () => {
    creds()
    mock.server.use(media())
    const out = await h.run('google:drive:download', ['--file-id', 'c', '--json'])
    expect(out.code, out.stderr).toBe(0)
    expect(assertEnvelope(parse(out)).result).toEqual({
      id: 'c', name: 'c.pdf', extension: 'pdf', content_type: 'application/pdf',
      size: PDF.length, exported: false, base64: PDF.toString('base64'),
    })
    // The fetch asks for the content, not the metadata, on the second call.
    expect(new URL(mock.seen[1].url).searchParams.get('alt')).toBe('media')
  })

  it('exports a Google Doc as PDF and a Sheet as CSV, and says it exported', async () => {
    for (const [mime, type, extension] of [
      ['application/vnd.google-apps.document', 'application/pdf', 'pdf'],
      ['application/vnd.google-apps.spreadsheet', 'text/csv', 'csv'],
    ] as const) {
      creds()
      mock.server.use(
        http.get(/\/drive\/v3\/files\/[^/?]+\/export$/, ({request}) =>
          new Response('exported', {headers: {'content-type': new URL(request.url).searchParams.get('mimeType')!}})),
        meta({id: 'doc', name: 'notes', mimeType: mime}),
      )
      const out = await h.run('google:drive:download', ['--file-id', 'doc', '--json'])
      expect(out.code, out.stderr).toBe(0)
      const env = assertEnvelope<{content_type: string; extension: string; exported: boolean}>(parse(out))
      expect([env.result!.content_type, env.result!.extension, env.result!.exported]).toEqual([type, extension, true])
      expect(mock.seen.some((r) => new URL(r.url).searchParams.get('mimeType') === type)).toBe(true)
      await h.fresh()
    }
  })

  it('exports a native file in the form asked for instead', async () => {
    creds()
    mock.server.use(
      http.get(/\/drive\/v3\/files\/[^/?]+\/export$/, ({request}) =>
        new Response('plain', {headers: {'content-type': new URL(request.url).searchParams.get('mimeType')!}})),
      meta({id: 'doc', name: 'notes', mimeType: 'application/vnd.google-apps.document'}),
    )
    const out = await h.run('google:drive:download', ['--file-id', 'doc', '--export-mime', 'text/plain', '--json'])
    expect(assertEnvelope<{extension: string}>(parse(out)).result!.extension).toBe('txt')
  })

  it('refuses a folder and a file over the limit', async () => {
    creds()
    mock.server.use(meta({id: 'f-sep', name: '2026-09', mimeType: FOLDER}))
    expect(assertEnvelope(parse(await h.run('google:drive:download', ['--file-id', 'f-sep', '--json']))).error)
      .toMatchObject({code: expect.any(String)})
    await h.fresh()
    creds()
    mock.server.use(media())
    // Drive reports the size, so the bytes are never asked for.
    const out = await h.run('google:drive:download', ['--file-id', 'c', '--max-bytes', '10', '--json'])
    expect(assertEnvelope(parse(out)).error).toBeTruthy()
    expect(mock.seen.filter((r) => new URL(r.url).searchParams.get('alt') === 'media')).toEqual([])
  })

  it('maps a 404 to RESOURCE_NOT_FOUND', async () => {
    creds()
    mock.server.use(http.get(/\/drive\/v3\/files\/missing$/, () => json({error: {code: 404, message: 'File not found: missing.'}}, {status: 404})))
    expect(assertEnvelope(parse(await h.run('google:drive:download', ['--file-id', 'missing', '--json']))).error)
      .toMatchObject({code: 'RESOURCE_NOT_FOUND'})
  })
})

describe('P-google drive upload', () => {
  const UPLOAD = /\/upload\/drive\/v3\/files(\/[^/]+)?$/
  const PDF = Buffer.from('%PDF-1.4 report').toString('base64')
  const bodies: Array<{method: string; url: string; type: string; text: string}> = []
  const upload = (status = 200, body: unknown = {id: 'new1', name: 'report.pdf', mimeType: 'application/pdf', modifiedTime: '2026-09-01T12:00:00.000Z', size: '15', md5Checksum: 'md5-new1', parents: ['root'], webViewLink: 'https://drive.google.com/file/d/new1/view'}) =>
    [http.post(UPLOAD, async ({request}) => {
      bodies.push({method: 'POST', url: request.url, type: request.headers.get('content-type') ?? '', text: await request.text()})
      return json(body, {status})
    }), http.patch(UPLOAD, async ({request}) => {
      bodies.push({method: 'PATCH', url: request.url, type: request.headers.get('content-type') ?? '', text: await request.text()})
      return json(body, {status})
    })]

  afterEach(() => {
    bodies.length = 0
  })

  it('creates a file in the folder with one multipart request holding the metadata and the bytes', async () => {
    creds()
    mock.server.use(...upload())
    const out = await h.run('google:drive:upload', ['--folder-id', 'root', '--name', 'report.pdf', '--content-type', 'application/pdf', '--content-base64', PDF, '--json'])
    expect(out.code, out.stderr).toBe(0)
    const env = assertEnvelope<Record<string, unknown>>(parse(out))
    expect(env.result).toEqual({id: 'new1', name: 'report.pdf', mimeType: 'application/pdf', modifiedTime: '2026-09-01T12:00:00.000Z', size: 15, md5Checksum: 'md5-new1', parents: ['root'], webViewLink: 'https://drive.google.com/file/d/new1/view', created: true})
    expect(bodies).toHaveLength(1)
    const [req] = bodies
    const url = new URL(req.url)
    expect([req.method, url.pathname]).toEqual(['POST', '/upload/drive/v3/files'])
    expect(url.searchParams.get('uploadType')).toBe('multipart')
    expect(url.searchParams.get('supportsAllDrives')).toBe('true')
    expect(url.searchParams.get('fields')).toContain('id,name,mimeType')
    const boundary = /^multipart\/related; boundary=(\S+)$/.exec(req.type)![1]
    const parts = req.text.split(`--${boundary}`)
    expect(parts).toHaveLength(4)
    expect(JSON.parse(parts[1].split('\r\n\r\n')[1])).toEqual({mimeType: 'application/pdf', name: 'report.pdf', parents: ['root']})
    expect(parts[2]).toContain('Content-Type: application/pdf\r\n\r\n%PDF-1.4 report\r\n')
    expect(parts[3]).toBe('--\r\n')
    expect(mock.seen[0].headers.authorization).toBe('Bearer gw-access')
  })

  it('replaces an existing file\'s content with PATCH and sends no parents', async () => {
    creds()
    mock.server.use(...upload())
    const out = await h.run('google:drive:upload', ['--file-id', 'new1', '--content-type', 'application/pdf', '--content-base64', PDF, '--json'])
    expect(out.code, out.stderr).toBe(0)
    expect(assertEnvelope<{created: boolean}>(parse(out)).result!.created).toBe(false)
    const [req] = bodies
    expect([req.method, new URL(req.url).pathname]).toEqual(['PATCH', '/upload/drive/v3/files/new1'])
    const boundary = /boundary=(\S+)$/.exec(req.type)![1]
    expect(JSON.parse(req.text.split(`--${boundary}`)[1].split('\r\n\r\n')[1])).toEqual({mimeType: 'application/pdf'})
  })

  it('refuses input it cannot upload before any request', async () => {
    creds()
    const cases = [
      ['--name', 'report.pdf', '--content-type', 'application/pdf', '--content-base64', PDF],
      ['--folder-id', 'root', '--content-type', 'application/pdf', '--content-base64', PDF],
      ['--folder-id', 'root', '--file-id', 'new1', '--name', 'x', '--content-type', 'application/pdf', '--content-base64', PDF],
      ['--folder-id', 'root', '--name', 'report.pdf', '--content-type', 'application/pdf', '--content-base64', 'not base64!'],
      ['--folder-id', 'root', '--name', 'doc', '--content-type', 'application/vnd.google-apps.document', '--content-base64', PDF],
      ['--folder-id', 'root', '--name', 'big.bin', '--content-type', 'application/octet-stream', '--content-base64', Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64')],
    ]
    for (const argv of cases) {
      const env = assertEnvelope(parse(await h.run('google:drive:upload', [...argv, '--json'])))
      expect(env.error, argv.join(' ').slice(0, 80)).toMatchObject({code: 'INVALID_INPUT'})
      await h.fresh()
    }
    expect(mock.seen).toEqual([])
  })

  it('a dry run sends nothing', async () => {
    creds()
    mock.server.use(...upload())
    const out = await h.run('google:drive:upload', ['--folder-id', 'root', '--name', 'report.pdf', '--content-type', 'application/pdf', '--content-base64', PDF, '--dry-run', '--json'])
    expect(out.code, out.stderr).toBe(0)
    expect(bodies).toEqual([])
  })

  it('a 403 names the drive.file scope', async () => {
    creds()
    mock.server.use(...upload(403, {error: {code: 403, message: 'Request had insufficient authentication scopes.'}}))
    const env = assertEnvelope(parse(await h.run('google:drive:upload', ['--folder-id', 'root', '--name', 'report.pdf', '--content-type', 'application/pdf', '--content-base64', PDF, '--json'])))
    expect(env.error).toMatchObject({code: 'INSUFFICIENT_ACCESS', syntaxGuide: expect.stringContaining('drive.file')})
  })
})
