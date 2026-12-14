'use strict'
/**
 * Media converter action library.
 * Uses fluent-ffmpeg for media transformations.
 */
const path = require('path')
const fs = require('fs')
const os = require('os')

let ffmpeg
try {
    ffmpeg = require('fluent-ffmpeg')
    // Same binary resolution as TTS: ffmpeg-static's postinstall never
    // runs on BeraHost (--ignore-scripts), so point fluent-ffmpeg at a
    // binary that actually exists.
    ffmpeg.setFfmpegPath(require('./tts').resolveFfmpegBin())
} catch { ffmpeg = null }


const tmpDir = os.tmpdir()

/**
 * Get a safe temp file path.
 */
const tmpFile = (ext) => path.join(tmpDir, `bera_conv_${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`)

/**
 * Convert audio/video buffer using ffmpeg.
 * @param {Buffer} inputBuf  Input media buffer
 * @param {string} inputExt  Input extension (mp4, mp3, ogg, webm, etc.)
 * @param {string} outputExt  Output extension (mp3, ogg, mp4, gif, etc.)
 * @param {object} opts  Optional ffmpeg options: { audioBitrate, videoBitrate, fps, size }
 * @returns {Promise<{ success: boolean, buffer?: Buffer, error?: string }>}
 */
const convertMedia = (inputBuf, inputExt, outputExt, opts = {}) => new Promise((resolve) => {
    if (!ffmpeg) return resolve({ success: false, error: 'ffmpeg/fluent-ffmpeg not installed' })

    const inFile  = tmpFile(inputExt.replace('.', ''))
    const outFile = tmpFile(outputExt.replace('.', ''))

    try { fs.writeFileSync(inFile, inputBuf) } catch (e) {
        return resolve({ success: false, error: `Could not write temp file: ${e.message}` })
    }

    const cmd = ffmpeg(inFile)

    if (opts.audioBitrate) cmd.audioBitrate(opts.audioBitrate)
    if (opts.videoBitrate) cmd.videoBitrate(opts.videoBitrate)
    if (opts.fps) cmd.fps(opts.fps)
    if (opts.size) cmd.size(opts.size)
    if (opts.vf) cmd.videoFilters(opts.vf)
    if (opts.noVideo || ['mp3', 'ogg', 'aac', 'flac', 'wav', 'm4a'].includes(outputExt)) cmd.noVideo()
    if (opts.noAudio) cmd.noAudio()
    if (outputExt === 'gif') { cmd.fps(opts.fps || 10).size(opts.size || '320x?').noAudio() }

    cmd.output(outFile)
        .on('end', () => {
            try {
                const buffer = fs.readFileSync(outFile)
                fs.unlinkSync(inFile)
                fs.unlinkSync(outFile)
                resolve({ success: true, buffer })
            } catch (e) { resolve({ success: false, error: e.message }) }
        })
        .on('error', (e) => {
            try { fs.unlinkSync(inFile) } catch {}
            try { fs.unlinkSync(outFile) } catch {}
            resolve({ success: false, error: e.message })
        })
        .run()
})

/**
 * Convert image buffer using ffmpeg.
 */
const convertImage = async (inputBuf, toFormat, opts = {}) => {
    const fmt = toFormat.toLowerCase().replace('jpg', 'jpeg')
    const ext = fmt === 'jpeg' ? 'jpg' : fmt
    const vf = []
    if (opts.width || opts.height) vf.push(`scale=${opts.width || -2}:${opts.height || -2}:force_original_aspect_ratio=decrease`)
    if (opts.grayscale) vf.push('hue=s=0')
    if (opts.rotate) vf.push(`rotate=${opts.rotate}*PI/180`)
    if (opts.blur) vf.push(`boxblur=${Math.max(1, Math.round(opts.blur))}`)
    if (opts.flip) vf.push('vflip')
    if (opts.flop) vf.push('hflip')
    return convertMedia(inputBuf, 'img', ext, vf.length ? { vf: vf.join(',') } : {})
}

/**
 * Get media info using ffprobe.
 * @param {Buffer} inputBuf
 * @param {string} ext
 * @returns {Promise<{ success: boolean, info?: object, error?: string }>}
 */
const getMediaInfo = (inputBuf, ext) => new Promise((resolve) => {
    if (!ffmpeg) return resolve({ success: false, error: 'ffmpeg not installed' })

    const inFile = tmpFile(ext.replace('.', ''))
    try { fs.writeFileSync(inFile, inputBuf) } catch (e) {
        return resolve({ success: false, error: e.message })
    }

    ffmpeg.ffprobe(inFile, (err, data) => {
        try { fs.unlinkSync(inFile) } catch {}
        if (err) return resolve({ success: false, error: err.message })
        resolve({ success: true, info: data })
    })
})

module.exports = { convertMedia, convertImage, getMediaInfo }
