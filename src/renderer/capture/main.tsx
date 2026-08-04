import React from 'react'
import { createRoot } from 'react-dom/client'
import '../styles/globals.css'
import { CaptureApp } from './CaptureApp'

const container = document.getElementById('root')
if (!container) throw new Error('#root 容器不存在')

createRoot(container).render(
  <React.StrictMode>
    <CaptureApp />
  </React.StrictMode>
)
