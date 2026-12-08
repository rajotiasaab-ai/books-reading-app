import { useState, useEffect } from 'react'
import { BookOpen } from 'lucide-react'
import clsx from 'clsx'

interface Props {
  src?: string
  title: string
  author?: string
  id: string
  proxyFallback?: boolean
}

const PALETTES = [
  'from-amber-900/90 via-amber-950 to-stone-950',
  'from-stone-800 via-stone-900 to-black',
  'from-emerald-950 via-teal-950 to-stone-950',
  'from-blue-950 via-indigo-950 to-slate-950',
  'from-rose-950 via-red-950 to-stone-950',
  'from-purple-950 via-violet-950 to-stone-950',
]

export function getCoverGradient(id: string): string {
  const hash = id.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0)
  return PALETTES[hash % PALETTES.length]
}

export default function CoverImage({ src, title, author, id, proxyFallback = true }: Props) {
  const [imgSrc, setImgSrc] = useState<string | undefined>(src)
  const [triedProxy, setTriedProxy] = useState(false)
  const [broken, setBroken] = useState(!src)

  useEffect(() => {
    setImgSrc(src)
    setTriedProxy(false)
    setBroken(!src)
  }, [src, id])

  const handleBroken = () => {
    if (proxyFallback && src && !triedProxy && !src.startsWith('/api/proxy')) {
      setTriedProxy(true)
      setImgSrc(`/api/proxy?url=${encodeURIComponent(src)}`)
      return
    }
    setBroken(true)
  }

  if (!broken && imgSrc) {
    return (
      <img
        src={imgSrc}
        alt={title}
        loading="lazy"
        onError={handleBroken}
        onLoad={(e) => {
          // Catch 1x1 blank placeholder images returned by Open Library / Archive
          if (e.currentTarget.naturalWidth <= 2 || e.currentTarget.naturalHeight <= 2) {
            handleBroken()
          }
        }}
        className="w-full h-full object-cover"
      />
    )
  }

  const gradient = getCoverGradient(id)
  return (
    <div
      className={clsx(
        'w-full h-full bg-gradient-to-br flex flex-col justify-between p-4 pl-5 relative',
        gradient
      )}
    >
      <div className="my-auto text-center px-1.5 py-3 border border-amber-400/15 rounded-xl bg-black/15">
        <BookOpen className="w-7 h-7 mx-auto text-amber-400/55 mb-2 group-hover:scale-110 transition-transform" />
        <h3 className="text-white font-serif font-bold text-xs sm:text-sm line-clamp-3 leading-snug drop-shadow">
          {title}
        </h3>
        {author && (
          <p className="text-[10px] text-amber-200/70 truncate mt-1.5 font-sans">
            {author}
          </p>
        )}
      </div>
    </div>
  )
}
