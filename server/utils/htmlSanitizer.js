const sanitizeHtml = require('../libs/sanitizeHtml')
const { entities } = require('./htmlEntities')

/**
 *
 * @param {string} html
 * @returns {string}
 */
function sanitize(html) {
  if (typeof html !== 'string') {
    return ''
  }

  const sanitizerOptions = {
    allowedTags: ['p', 'ol', 'ul', 'li', 'a', 'strong', 'em', 'del', 'br', 'b', 'i'],
    disallowedTagsMode: 'discard',
    allowedAttributes: {
      a: ['href', 'name', 'target']
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowProtocolRelative: false
  }

  return sanitizeHtml(html, sanitizerOptions)
}
module.exports.sanitize = sanitize

function stripAllTags(html, shouldDecodeEntities = true) {
  if (typeof html !== 'string') return ''

  const sanitizerOptions = {
    allowedTags: [],
    disallowedTagsMode: 'discard'
  }

  let text = sanitizeHtml(html, sanitizerOptions)
  if (!shouldDecodeEntities) return text

  // Decoding can reveal a tag that was only encoded. Strip those, and keep
  // decoding plain text such as "&amp;" once no tag remains.
  for (let pass = 0; pass < 10; pass++) {
    const decoded = decodeHTMLEntities(text)
    if (decoded === text) return text
    if (!decoded.includes('<')) {
      text = decoded
      continue
    }

    const stripped = sanitizeHtml(decoded, sanitizerOptions)
    if (stripped === text) return decoded
    text = stripped
  }

  return text.includes('<') ? sanitizeHtml(text, sanitizerOptions) : text
}
module.exports.stripAllTags = stripAllTags

function decodeHTMLEntities(strToDecode) {
  return strToDecode.replace(/&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([a-zA-Z][a-zA-Z0-9]*);?)/g, function (entity, hex, dec) {
    if (hex !== undefined || dec !== undefined) {
      const codePoint = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10)
      if (codePoint === 0) return ''
      if (Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff)) {
        return String.fromCodePoint(codePoint)
      }
      return entity
    }
    if (entity in entities) {
      return entities[entity]
    }
    return entity
  })
}
