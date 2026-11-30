// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Prompt One, Inc.
import {Flags} from '@oclif/core'

import {GoogleBaseCommand} from '../../base.js'
import {DRIVE_UPLOAD_MAX_BYTES} from '../../client.js'
import {FILE_FIELDS, FILE_SHAPE_FIELDS, FOLDER_MIME, toDriveFile, type DriveApiFile} from '../../drive-files.js'
import type {AciMetadata, CommandExample, FlagCategorization, ResponseShape} from '../../../../../core/contract/aci.js'

const EXAMPLE = {id: '1NeW', name: 'report.pdf', mimeType: 'application/pdf', modifiedTime: '2026-09-01T12:00:00.000Z', size: 48213, md5Checksum: '9e107d9d372bb6826bd81d3542a419d6', parents: ['1AbCdEfGhIjK'], webViewLink: 'https://drive.google.com/file/d/1NeW/view', created: true}

/**
 * Upload a file to a Drive folder, or replace an existing file's content.
 * The content travels as base64 in a flag, so the command suits documents
 * a program produced (a report, an export) of at most 5 MB. Needs the
 * `drive.file` scope, or `drive`.
 */
export default class DriveUpload extends GoogleBaseCommand {
  static override description = 'Upload a file to a Google Drive folder, or replace the content of an existing file (5 MB at most)'

  static override aciMetadata: AciMetadata = {
    mutability: 'create',
    idempotent: false,
    reversible: true,
    blastRadius: 'single_record',
    apiCallsConsumed: 1,
    requiresConfirmation: false,
    prerequisites: [],
  }

  static override aciExamples: CommandExample[] = [
    {
      description: 'Upload a PDF to a folder',
      command: '$BIN google drive upload --folder-id 1AbCdEfGhIjK --name "report.pdf" --content-type application/pdf --content-base64 JVBERi0xLjQK --json',
      responseShape: EXAMPLE,
    },
    {
      description: 'Replace an existing file\'s content, keeping its id and link',
      command: '$BIN google drive upload --file-id 1NeW --content-type application/pdf --content-base64 JVBERi0xLjQK --json',
    },
    {
      description: 'Preview the upload without sending it (dry run)',
      command: '$BIN google drive upload --folder-id 1AbCdEfGhIjK --name "report.pdf" --content-type application/pdf --content-base64 JVBERi0xLjQK --dry-run',
    },
  ]

  static override responseShape: ResponseShape = {
    description: 'The uploaded file\'s metadata',
    fields: {
      ...FILE_SHAPE_FIELDS,
      created: {type: 'boolean', description: 'True for a new file, false when an existing file\'s content was replaced'},
    },
    example: EXAMPLE,
  }

  static override flagCategories: FlagCategorization = {
    'folder-id': ['bulk'],
    name: ['bulk'],
    'file-id': ['bulk'],
    'content-type': ['bulk'],
    'content-base64': ['bulk'],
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
    'folder-id': Flags.string({
      description: 'Id of the Drive folder a new file goes in (with --name)',
    }),
    name: Flags.string({
      description: 'File name, with its extension; with --file-id, renames the file',
    }),
    'file-id': Flags.string({
      description: 'Id of an existing file whose content to replace, in place of --folder-id',
    }),
    'content-type': Flags.string({
      description: 'MIME type of the content, e.g. application/pdf, application/json, text/plain',
      required: true,
    }),
    'content-base64': Flags.string({
      description: 'The file\'s bytes, base64-encoded (5 MB at most once decoded)',
      required: true,
    }),
  }

  async run(): Promise<void> {
    if (this.shouldSkipExecution()) return
    this.registerMutation()
    const {flags} = await this.parse(DriveUpload)
    const example = '$BIN google drive upload --folder-id 1AbCdEfGhIjK --name "report.pdf" --content-type application/pdf --content-base64 JVBERi0xLjQK --json'

    const fileId = flags['file-id']
    if (fileId ? Boolean(flags['folder-id']) : !(flags['folder-id'] && flags.name)) {
      this.outputError({code: 'INVALID_INPUT', message: 'Give --folder-id and --name for a new file, or --file-id alone to replace a file\'s content', workingExample: example})
      return
    }
    if (flags['content-type'].startsWith('application/vnd.google-apps.') || flags['content-type'] === FOLDER_MIME) {
      this.outputError({code: 'INVALID_INPUT', message: `--content-type ${flags['content-type']} is a Google-native type; upload a file type such as application/pdf`, workingExample: example})
      return
    }
    const encoded = flags['content-base64'].replace(/\s+/g, '')
    if (encoded === '' || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
      this.outputError({code: 'INVALID_INPUT', message: '--content-base64 is not base64', workingExample: example})
      return
    }
    const content = new Uint8Array(Buffer.from(encoded, 'base64'))
    if (content.byteLength > DRIVE_UPLOAD_MAX_BYTES) {
      this.outputError({code: 'INVALID_INPUT', message: `The content is ${content.byteLength} bytes; one upload holds at most ${DRIVE_UPLOAD_MAX_BYTES}`, workingExample: example})
      return
    }
    // The preview names the upload without echoing the content.
    if (this.isDryRun(flags, {folderId: flags['folder-id'], fileId, name: flags.name, contentType: flags['content-type'], bytes: content.byteLength})) return

    try {
      const conn = await this.getConnection()
      const file = await conn.driveUpload({fileId, folderId: flags['folder-id'], name: flags.name, contentType: flags['content-type'], content}, FILE_FIELDS) as DriveApiFile

      await this.outputResult({...toDriveFile(file), created: !fileId}, this.buildContext({
        returned: 1,
        relatedCommands: [
          `$BIN google drive get --file-id ${file.id} --json`,
          `$BIN google drive upload --file-id ${file.id} --content-type ${flags['content-type']} --content-base64 <base64> --json`,
        ],
      }))
    } catch (error) {
      const formatted = this.formatError(error)
      if (formatted.code === 'INSUFFICIENT_ACCESS') {
        formatted.syntaxGuide = 'Uploading needs the drive.file scope (or drive) on these credentials, and a folder they may add files to. '
          + 'For a service account, add https://www.googleapis.com/auth/drive.file to its domain-wide delegation; for OAuth, mint the refresh token with it.'
      }
      this.outputError(formatted)
    }
  }
}
