import React, { useEffect } from 'react';
import logoGiadat from '../assets/logo_giadat.png';
import { navigateToPath } from '../utils/navigation';

/**
 * Clean, mobile-first shell for public land-price lookup.
 * Admin remains accessible directly via /admin (preserving base path such as /giadat/admin)
 * and discreet keyboard shortcut (Ctrl+Shift+A / Alt+Shift+A) without displaying a public link.
 */
export const Layout: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.altKey) && event.shiftKey && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        navigateToPath('/admin');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  return (
    <div className="min-h-screen flex flex-col bg-[#F6F7F8] text-[#1F2429]">
      <header className="sticky top-0 z-30 border-b border-[#E2E5E9] bg-white">
        <div className="h-[3px] w-full bg-[#09a463]" aria-hidden="true" />
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
          <div className="flex items-center min-w-0">
            <img
              src={logoGiadat}
              alt="TRA CỨU GIÁ ĐẤT KHÁNH HÒA"
              className="block h-[43px] sm:h-[48px] w-auto max-w-full object-contain select-none"
            />
            <h1 className="sr-only">TRA CỨU GIÁ ĐẤT KHÁNH HÒA</h1>
          </div>
        </div>
      </header>

      <main className="flex-1 w-full">
        <div className="mx-auto max-w-5xl px-3.5 py-4 sm:px-6 sm:py-6">
          {children}
        </div>
      </main>

      <footer className="border-t border-[#E2E5E9] bg-white">
        <div className="mx-auto max-w-5xl px-4 py-3 sm:px-6 text-[11px] leading-relaxed text-[#6B7280] flex items-center justify-center text-center">
          <span>© 2026 giadat.online</span>
        </div>
      </footer>
    </div>
  );
};
