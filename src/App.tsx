import { useEffect } from 'react'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import Library from './components/Library/Library'
import Viewer from './components/Viewer/Viewer'
import Navbar from './components/UI/Navbar'
import { useAuthStore } from './store/authStore'
import { useLibraryStore } from './store/libraryStore'

function App() {
  const userId = useAuthStore((s) => s.user?.id)

  useEffect(() => {
    void useAuthStore.getState().refresh()
  }, [])

  // Whenever someone is signed in (fresh login or returning visit), merge library with the account.
  useEffect(() => {
    if (userId) void useLibraryStore.getState().syncWithCloud()
  }, [userId])

  return (
    <BrowserRouter>
      <div className="min-h-screen bg-gray-950 flex flex-col">
        <Navbar />
        <main className="flex-1">
          <Routes>
            <Route path="/" element={<Library />} />
            <Route path="/read/:bookId" element={<Viewer />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  )
}

export default App
