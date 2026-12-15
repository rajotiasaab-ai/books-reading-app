const DANGEROUS_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'applet',
  'svg',
  'math',
  'style',
  'link',
  'meta',
  'base',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'noscript',
])

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'poster'])

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isUnsafeUrl(value: string): boolean {
  const normalized = value.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase()
  return (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:text/html') ||
    normalized.startsWith('data:image/svg+xml')
  )
}

export function sanitizeHtml(rawHtml: string): string {
  const parser = new DOMParser()
  const doc = parser.parseFromString(rawHtml, 'text/html')
  const root = doc.body

  const walk = (node: Element) => {
    const children = Array.from(node.children)
    for (const child of children) {
      const tag = child.tagName.toLowerCase()
      if (DANGEROUS_TAGS.has(tag)) {
        child.remove()
        continue
      }

      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase()
        if (name.startsWith('on') || name === 'srcdoc') {
          child.removeAttribute(attr.name)
          continue
        }
        if (URL_ATTRS.has(name) && isUnsafeUrl(attr.value)) {
          child.removeAttribute(attr.name)
        }
      }

      if (tag === 'a') {
        child.setAttribute('rel', 'noopener noreferrer')
        child.setAttribute('target', '_blank')
      }

      walk(child)
    }
  }

  walk(root)
  return root.innerHTML
}
