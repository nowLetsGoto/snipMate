import type { Config } from 'tailwindcss'

/**
 * 设计令牌（来自 PRD §3.2 "简约小清新"视觉语言）
 * 颜色 / 圆角 / 阴影 / 字体全部收敛在此，业务代码禁止散写十六进制色值。
 */
export default {
  content: ['./src/renderer/**/*.{html,ts,tsx}'],
  theme: {
    extend: {
      colors: {
        primary: {
          DEFAULT: '#5BC8B5',
          soft: '#E5F7F3',
          dark: '#46B3A0'
        },
        accent: {
          DEFAULT: '#7AA2F7',
          soft: '#EBF1FE'
        },
        danger: {
          DEFAULT: '#F28B82',
          soft: '#FDEEEC'
        },
        ink: {
          DEFAULT: '#2D3748',
          secondary: '#718096',
          disabled: '#A0AEC0'
        },
        paper: '#FFFFFF',
        mist: '#F6F8F9'
      },
      borderRadius: {
        card: '10px',
        ctrl: '6px',
        pin: '8px'
      },
      boxShadow: {
        soft: '0 4px 16px rgba(0,0,0,0.08)',
        pop: '0 8px 24px rgba(0,0,0,0.12)'
      },
      fontFamily: {
        sans: ['Inter', 'PingFang SC', 'Microsoft YaHei', 'system-ui', 'sans-serif']
      },
      transitionDuration: {
        DEFAULT: '150ms'
      }
    }
  },
  plugins: []
} satisfies Config
