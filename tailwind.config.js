/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        sepia: {
          50: '#fdf8f0',
          100: '#faebd7',
          200: '#f5d5a0',
          300: '#e8b87d',
          400: '#c8945a',
          500: '#a0734a',
          600: '#7d5a3c',
          700: '#5c3d28',
          800: '#3d2b1a',
          900: '#1f160d',
        }
      },
      fontFamily: {
        'reader': ['Georgia', 'Times New Roman', 'serif'],
        'ui': ['Inter', 'system-ui', 'sans-serif'],
      },
      keyframes: {
        'fade-in': {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        'slide-up': {
          '0%': { opacity: '0', transform: 'translate(-50%, 12px)' },
          '100%': { opacity: '1', transform: 'translate(-50%, 0)' },
        },
        'slide-down': {
          '0%': { opacity: '0', transform: 'translateY(-8px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        'slide-right': {
          '0%': { opacity: '0', transform: 'translateX(-16px)' },
          '100%': { opacity: '1', transform: 'translateX(0)' },
        },
      },
      animation: {
        'fade-in': 'fade-in 150ms ease-out',
        'slide-up': 'slide-up 200ms ease-out',
        'slide-down': 'slide-down 180ms ease-out',
        'slide-right': 'slide-right 200ms ease-out',
      },
    },
  },
  plugins: [],
}
