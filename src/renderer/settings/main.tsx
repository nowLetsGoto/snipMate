import React from 'react'
import { createRoot } from 'react-dom/client'
import '../styles/globals.css'
import { SettingsApp } from './SettingsApp'

const container = document.getElementById('root')
if (!container) throw new Error('#root 容器不存在')

createRoot(container).render(
  <React.StrictMode>
    <SettingsApp />
  </React.StrictMode>
)
