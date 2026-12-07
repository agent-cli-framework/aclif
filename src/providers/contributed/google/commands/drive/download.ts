// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Prompt One, Inc.
import {Flags} from '@oclif/core'

import {GoogleBaseCommand} from '../../base.js'
import {FOLDER_MIME, type DriveApiFile} from '../../drive-files.js'
import type {AciMetadata, CommandExample, FlagCategorization, ResponseShape} from '../../../../../core/contract/aci.js'

/**
 * How each Google-native type leaves Drive, and the extension that export has. A native file is
 * not a binary in Drive, so it is converted on the way out; `--export-mime` overrides the choice.
 * Documents and presentations default to PDF because the common reason to download one whole is
 * to read or show it; a spreadsheet defaults to CSV because the common reason is to read its rows.
 */
const NATIVE_EXPORT: Record<string, {mime: string; extension: string}> = {
  'application/vnd.google-apps.document': {mime: 'application/pdf', extension: 'pdf'},
  'application/vnd.google-apps.presentation': {mime: 'application/pdf', extension: 'pdf'},
  'application/vnd.google-apps.drawing': {mime: 'application/pdf', extension: 'pdf'},
  'application/vnd.google-apps.spreadsheet': {mime: 'text/csv', extension: 'csv'},
}

const EXTENSION_OF: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/json': 'json',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/zip': 'zip',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'text/csv': 'csv',
  'text/html': 'html',
  'text/plain': 'txt',
}

const OUT = {
  id: '1XyZ',
  name: 'Screen record v1.pdf',
  extension: 'pdf',
  content_type: 'application/pdf',
  size: 48_213,
  exported: false,
  base64: 'JVBERi0xLjcK...',
}

/** The extension the content has: the export's, the content type's, else the name's. */
function extensionOf(name: string, contentType: string): string {
  const known = EXTENSION_OF[contentType.split(';')[0].trim().toLowerCase()]
  if (known) return known
  const dot = name.lastIndexOf('.')
  const tail = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1) : ''
  return /^[A-Za-z0-9]{1,8}$/.test(tail) ? tail.toLowerCase() : ''
}

export default class DriveDownload extends GoogleBaseCommand {
  static override description = 'Download the content of one Google Drive file as base64'

  static override aciMetadata: AciMetadata = {
    mutability: 'read',
    idempotent: true,
    reversible: false,
    blastRadius: 'single_record',
    apiCallsConsumed: 2,
    requiresConfirmation: false,
    prerequisites: [],
  }

  static override aciExamples: CommandExample[] = [
    {
      description: 'Download a PDF',
      command: '$BIN google drive download --file-id 1XyZ --json',
      responseShape: OUT,
    },
    {
      description: 'A Google Doc, exported as plain text instead of PDF',
      command: '$BIN google drive download --file-id 1Doc --export-mime text/plain --json',
    },
    {
      description: 'Refuse anything over 5 MB',
      command: '$BIN google drive download --file-id 1XyZ --max-bytes 5000000 --json',
    },
  ]

  static override responseShape: ResponseShape = {
    description:
      'File content. A Google Doc, Sheet, Slides or Drawing is not a binary in Drive and is '
      + 'exported on the way out: documents, presentations and drawings as PDF, spreadsheets as '
      + 'CSV, unless --export-mime names another form. `exported` says whether that happened.',
    fields: {
      id: {type: 'string', description: 'Drive file id'},
      name: {type: 'string', description: 'File name'},
      extension: {type: 'string', description: 'File extension of the content returned'},
      content_type: {type: 'string', description: 'MIME type of the content returned'},
      size: {type: 'integer', description: 'Bytes of content'},
      exported: {type: 'boolean', description: 'Whether a Google-native file was converted'},
      base64: {type: 'string', description: 'The content, base64-encoded'},
    },
    example: OUT,
  }

  static override flagCategories: FlagCategorization = {
    'file-id': ['filtering'],
    'export-mime': ['filtering'],
    'max-bytes': ['filtering'],
    json: ['output'],
    'service-account-key': ['auth'],
    'delegated-user': ['auth'],
    'gw-client-id': ['auth'],
    'gw-client-secret': ['auth'],
    'refresh-token': ['auth'],
    'access-token': ['auth'],
    'service-account': ['auth'],
  }

  static override flags = {
    ...GoogleBaseCommand.baseFlags,
    'file-id': Flags.string({description: 'Drive file id', required: true}),
    'export-mime': Flags.string({
      description: 'The form a Google-native file is exported in (default: PDF, CSV for a spreadsheet)',
    }),
    'max-bytes': Flags.integer({description: 'Refuse content larger than this', default: 25_000_000}),
  }

  async run(): Promise<void> {
    if (this.shouldSkipExecution()) return
    const {flags} = await this.parse(DriveDownload)
    const maxBytes = flags['max-bytes']

    try {
      const conn = await this.getConnection()
      const file = await conn.driveGet<DriveApiFile>(`/files/${encodeURIComponent(flags['file-id'])}`, {
        fields: 'id,name,mimeType,size,trashed',
        supportsAllDrives: 'true',
      })
      if (file.mimeType === FOLDER_MIME) {
        this.outputError(this.formatError(new Error(`${file.name} is a folder, not a file (404)`)))
        return
      }
      const native = NATIVE_EXPORT[file.mimeType ?? '']
      const exportMime = native ? flags['export-mime'] ?? native.mime : flags['export-mime']
      // The metadata's size, where Drive reports one, so a file far over the limit is refused
      // before its bytes are fetched. A native file reports no size, so only the second check
      // below can refuse it.
      if (!exportMime && file.size !== undefined && Number(file.size) > maxBytes) {
        this.outputError(this.formatError(new Error(
          `file ${file.id} is ${file.size} bytes, over the ${maxBytes}-byte limit (too large)`,
        )))
        return
      }

      const {bytes, contentType} = await conn.streamFile(flags['file-id'], exportMime)
      if (bytes.length > maxBytes) {
        this.outputError(this.formatError(new Error(
          `file ${file.id} is ${bytes.length} bytes, over the ${maxBytes}-byte limit (too large)`,
        )))
        return
      }
      const name = file.name ?? file.id ?? ''
      await this.outputResult(
        {
          id: file.id,
          name,
          extension: extensionOf(name, contentType),
          content_type: contentType,
          size: bytes.length,
          exported: Boolean(native),
          base64: Buffer.from(bytes).toString('base64'),
        },
        this.buildContext({
          returned: 1,
          relatedCommands: [`$BIN google drive view-url --file-id ${file.id}`],
          refinements: native
            ? [`${name} is a Google ${file.mimeType?.split('.').pop()} and was exported as ${contentType}; --export-mime asks for another form.`]
            : [],
        }),
      )
    } catch (error) {
      this.outputError(this.formatError(error))
    }
  }
}
