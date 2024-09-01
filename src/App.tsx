import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import JSZip from 'jszip'
import { PDFDocument, PDFName } from 'pdf-lib'

type OutputFormat = 'image/png' | 'image/jpeg'
type FileKind = 'image' | 'pdf' | 'archive' | 'unsupported'
type JobStatus = 'queued' | 'processing' | 'done' | 'error'

interface Job {
  id: string
  file: File
  name: string
  kind: FileKind
  sizeBefore: number
  sizeAfter?: number
  status: JobStatus
  message: string
  removed: string[]
  outputName?: string
  blob?: Blob
  url?: string
}

interface ScrubResult {
  blob: Blob
  removed: string[]
}

const IMAGE_RE = /\.(jpe?g|png|webp)$/i
const PDF_RE = /\.pdf$/i
const ARCHIVE_RE = /\.(docx|xlsx|pptx|zip)$/i
const METADATA_PATH_RE = /(^|\/)(docProps|customXml|.*_rels.*\.rels|.*[Mm]eta.*|.*[Tt]humbnails?.*|.*\.ds_store$)/i
const CORE_PATH_RE = /(^|\/)docProps\/(core|app|custom)\.xml$/i

function kindOf(file: File): FileKind {
  if (IMAGE_RE.test(file.name) || file.type.startsWith('image/')) return 'image'
  if (PDF_RE.test(file.name) || file.type === 'application/pdf') return 'pdf'
  if (ARCHIVE_RE.test(file.name)) return 'archive'
  return 'unsupported'
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function baseName(name: string): string {
  return name.replace(/\.[^.]+$/, '')
}

function outputNameFor(name: string, format: OutputFormat): string {
  const base = baseName(name)
  if (kindOf(new File([], name)) === 'image') {
    return format === 'image/png' ? `${base}.clean.png` : `${base}.clean.jpg`
  }
  const dot = name.lastIndexOf('.')
  const extension = dot >= 0 ? name.slice(dot) : ''
  return `${base}.clean${extension}`
}

function decodeImage(file: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file)
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Could not decode this image'))
    }
    image.src = url
  })
}

async function cleanImage(file: File, format: OutputFormat, quality: number): Promise<ScrubResult> {
  const image = await decodeImage(file)
  const canvas = document.createElement('canvas')
  canvas.width = image.naturalWidth || image.width
  canvas.height = image.naturalHeight || image.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas is unavailable in this browser')
  context.drawImage(image, 0, 0)
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error('Could not re-encode this image'))),
      format,
      quality,
    )
  })
  return {
    blob,
    removed: ['EXIF tags', 'GPS coordinates', 'XMP packets', 'Author / camera fields', 'Embedded thumbnails', 'ICC profile blocks'],
  }
}

interface InfoDictHolder {
  getInfoDict: () => { delete: (key: PDFName) => boolean }
}

async function cleanPdf(file: File): Promise<ScrubResult> {
  const document = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true, updateMetadata: false })
  document.setTitle('')
  document.setAuthor('')
  document.setSubject('')
  document.setKeywords([])
  document.setCreator('')
  document.setProducer('')
  const info = (document as unknown as InfoDictHolder).getInfoDict()
  info.delete(PDFName.CreationDate)
  info.delete(PDFName.ModDate)
  const saved = await document.save()
  const buffer = saved.buffer.slice(saved.byteOffset, saved.byteOffset + saved.byteLength) as ArrayBuffer
  return {
    blob: new Blob([buffer], { type: 'application/pdf' }),
    removed: ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer', 'Creation date', 'Modification date'],
  }
}

async function cleanArchive(file: File): Promise<ScrubResult> {
  const zip = await JSZip.loadAsync(await file.arrayBuffer())
  const targets: string[] = []
  zip.forEach((_relativePath, entry) => {
    if (METADATA_PATH_RE.test(entry.name) || CORE_PATH_RE.test(entry.name)) targets.push(entry.name)
  })
  const removed: string[] = []
  for (const target of targets) {
    zip.remove(target)
    removed.push(target)
  }
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' })
  return { blob, removed }
}

async function scrubFile(file: File, format: OutputFormat, quality: number): Promise<ScrubResult> {
  const kind = kindOf(file)
  if (kind === 'image') return cleanImage(file, format, quality)
  if (kind === 'pdf') return cleanPdf(file)
  if (kind === 'archive') return cleanArchive(file)
  throw new Error('Use an image, PDF, DOCX, XLSX, PPTX or ZIP file')
}

const statusLabels: Record<JobStatus, string> = {
  queued: 'Queued',
  processing: 'Working',
  done: 'Clean',
  error: 'Failed',
}

export default function App() {
  const [jobs, setJobs] = useState<Job[]>([])
  const [format, setFormat] = useState<OutputFormat>('image/png')
  const [quality, setQuality] = useState(0.9)
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const urlsRef = useRef<string[]>([])

  useEffect(() => {
    const urls = urlsRef.current
    return () => urls.forEach((url) => URL.revokeObjectURL(url))
  }, [])

  const patchJob = useCallback((id: string, patch: Partial<Job>) => {
    setJobs((previous) => previous.map((job) => (job.id === id ? { ...job, ...patch } : job)))
  }, [])

  const addFiles = useCallback(
    async (incoming: FileList | File[]) => {
      const files = Array.from(incoming)
      if (!files.length) return
      const queued: Job[] = files.map((file) => ({
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        file,
        name: file.name,
        kind: kindOf(file),
        sizeBefore: file.size,
        status: 'queued',
        message: 'Waiting in queue',
        removed: [],
      }))
      setJobs((previous) => [...queued, ...previous])
      setBusy(true)
      for (const entry of queued) {
        patchJob(entry.id, { status: 'processing', message: 'Scrubbing locally…' })
        try {
          const result = await scrubFile(entry.file, format, quality)
          const url = URL.createObjectURL(result.blob)
          urlsRef.current.push(url)
          patchJob(entry.id, {
            status: 'done',
            message: 'Clean copy ready',
            sizeAfter: result.blob.size,
            removed: result.removed,
            outputName: outputNameFor(entry.name, format),
            blob: result.blob,
            url,
          })
        } catch (error) {
          patchJob(entry.id, {
            status: 'error',
            message: error instanceof Error ? error.message : 'Could not clean this file',
          })
        }
      }
      setBusy(false)
    },
    [format, patchJob, quality],
  )

  const stats = useMemo(() => {
    const done = jobs.filter((job) => job.status === 'done')
    const removed = done.reduce((total, job) => total + Math.max(0, job.sizeBefore - (job.sizeAfter ?? job.sizeBefore)), 0)
    return { total: jobs.length, done: done.length, removed }
  }, [jobs])

  const downloadAll = useCallback(async () => {
    const done = jobs.filter((job) => job.status === 'done' && job.blob && job.outputName)
    if (!done.length) return
    const zip = new JSZip()
    const used = new Map<string, number>()
    for (const job of done) {
      const name = job.outputName!
      const count = used.get(name) ?? 0
      used.set(name, count + 1)
      const unique = count === 0 ? name : `${baseName(name)}-${count + 1}${name.slice(baseName(name).length)}`
      zip.file(unique, job.blob!)
    }
    const bundle = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' })
    const url = URL.createObjectURL(bundle)
    const link = document.createElement('a')
    link.href = url
    link.download = 'scrubbed-files.zip'
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }, [jobs])

  const clearCompleted = useCallback(() => {
    setJobs((previous) => previous.filter((job) => job.status !== 'done'))
  }, [])

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">MS</span>
          <div>
            <h1>Metadata Scrubber</h1>
            <p>Strip identifying data before you share a file.</p>
          </div>
        </div>
        <div className="topbar-badges">
          <span className="pill pill-accent">Client-side only</span>
          <span className="pill">No uploads</span>
        </div>
      </header>

      <main className="layout">
        <section className="card drop-card" aria-label="Add files">
          <div
            className={`dropzone${dragging ? ' is-dragging' : ''}`}
            onDragOver={(event) => {
              event.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault()
              setDragging(false)
              void addFiles(event.dataTransfer.files)
            }}
            onClick={() => inputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') inputRef.current?.click()
            }}
          >
            <div className="drop-icon">＋</div>
            <h2>Drop files here</h2>
            <p>Images, PDFs, DOCX, XLSX, PPTX and ZIP archives</p>
            <span className="button button-primary">Choose files</span>
            <input
              ref={inputRef}
              type="file"
              multiple
              hidden
              accept=".jpg,.jpeg,.png,.webp,.pdf,.docx,.xlsx,.pptx,.zip,image/jpeg,image/png,image/webp,application/pdf"
              onChange={(event) => {
                if (event.target.files) void addFiles(event.target.files)
                event.target.value = ''
              }}
            />
          </div>

          <div className="controls">
            <div className="control">
              <label htmlFor="format">Image output format</label>
              <div className="segmented" id="format">
                <button
                  type="button"
                  className={format === 'image/png' ? 'active' : ''}
                  onClick={() => setFormat('image/png')}
                >
                  PNG
                </button>
                <button
                  type="button"
                  className={format === 'image/jpeg' ? 'active' : ''}
                  onClick={() => setFormat('image/jpeg')}
                >
                  JPEG
                </button>
              </div>
            </div>
            <div className="control">
              <label htmlFor="quality">JPEG quality <span className="mono">{Math.round(quality * 100)}%</span></label>
              <input
                id="quality"
                type="range"
                min="0.5"
                max="1"
                step="0.05"
                value={quality}
                disabled={format !== 'image/jpeg'}
                onChange={(event) => setQuality(Number(event.target.value))}
              />
            </div>
          </div>
        </section>

        <section className="stats" aria-label="Session summary">
          <div className="stat">
            <span className="stat-label">Files added</span>
            <strong className="mono">{stats.total}</strong>
          </div>
          <div className="stat">
            <span className="stat-label">Cleaned</span>
            <strong className="mono">{stats.done}</strong>
          </div>
          <div className="stat">
            <span className="stat-label">Data trimmed</span>
            <strong className="mono">{formatBytes(stats.removed)}</strong>
          </div>
        </section>

        <section className="card table-card">
          <div className="section-head">
            <div>
              <h2>File queue</h2>
              <p>Every operation happens in this browser tab.</p>
            </div>
            <div className="section-actions">
              <button type="button" className="button" onClick={() => void downloadAll()} disabled={!stats.done}>
                Download all
              </button>
              <button type="button" className="button button-ghost" onClick={clearCompleted} disabled={!stats.done}>
                Clear cleaned
              </button>
            </div>
          </div>

          {jobs.length === 0 ? (
            <div className="empty">
              <span className="empty-mark">◇</span>
              <h3>Nothing to clean yet</h3>
              <p>Add a file to see its before and after size and the metadata that was removed.</p>
            </div>
          ) : (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>File</th>
                    <th>Type</th>
                    <th>Status</th>
                    <th>Before</th>
                    <th>After</th>
                    <th>Removed</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((job) => (
                    <tr key={job.id}>
                      <td>
                        <span className="file-name mono" title={job.name}>{job.name}</span>
                        <span className="sub">{job.message}</span>
                      </td>
                      <td><span className="badge">{job.kind}</span></td>
                      <td><span className={`status status-${job.status}`}>{statusLabels[job.status]}</span></td>
                      <td className="mono nowrap">{formatBytes(job.sizeBefore)}</td>
                      <td className="mono nowrap">{formatBytes(job.sizeAfter)}</td>
                      <td>
                        <div className="chips">
                          {job.removed.length === 0 ? (
                            <span className="muted">—</span>
                          ) : (
                            <>
                              {job.removed.slice(0, 3).map((item) => (
                                <span className="chip mono" key={item} title={item}>{item}</span>
                              ))}
                              {job.removed.length > 3 && (
                                <span className="chip mono" title={job.removed.join('\n')}>+{job.removed.length - 3} more</span>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                      <td>
                        {job.url && job.outputName ? (
                          <a className="button button-small button-primary" href={job.url} download={job.outputName}>
                            Download
                          </a>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <footer className="footer">
          <span>Images are redrawn on a canvas. PDF fields are blanked. Office metadata parts are removed from the archive.</span>
          <span className="mono">{busy ? 'working locally' : 'idle'}</span>
        </footer>
      </main>
    </div>
  )
}
