import {t} from '../../../shared/language.mjs'
import React from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
const plugins = [remarkGfm]
// Card content is data. Do not run embedded HTML or fetch images from model output.
const components = {
  a: ({ children, href }: any) => (
    <span className="markdown-link" title={href}>
      {children}
    </span>
  ),
  img: ({ alt }: any) => <span className="markdown-image">{t("〔图片：")}{alt || t("未命名")}〕</span>,
}
export default function MarkdownRenderer({ text }: { text: string }) {
  return (
    <ReactMarkdown remarkPlugins={plugins} skipHtml components={components}>
      {text}
    </ReactMarkdown>
  )
}
