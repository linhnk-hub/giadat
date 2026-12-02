import React from 'react';
import { AlertCircle, ArrowLeft, Loader2, ShieldCheck } from 'lucide-react';
import { useAdminAuth } from '../../context/AdminAuthContext';
import { navigateToPath } from '../../utils/navigation';

export const AdminLoginPage: React.FC = () => {
  const { signInWithGoogle, errorMessage, isBusy } = useAdminAuth();

  return (
    <div className="min-h-screen bg-[#F6F7F8] flex flex-col">
      <div className="h-[3px] w-full bg-[#09a463]" aria-hidden="true" />
      <div className="flex flex-1 flex-col justify-start px-4 pt-4 pb-10 sm:px-6 sm:pt-6 lg:px-8">
        <div className="mx-auto w-full max-w-md">
          <button
            type="button"
            onClick={() => navigateToPath('/')}
            className="mb-3 inline-flex items-center gap-1.5 text-[13px] font-medium text-[#4B5563] hover:text-[#09a463] transition-colors cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            Quay lại Trang chủ
          </button>

          <div className="banking-card overflow-hidden">
            {/* Institutional Header */}
            <div className="bg-[#09a463] px-6 py-5 text-white border-b-2 border-[#0B5D3F]">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-white/15 border border-white/20 text-white">
                  <ShieldCheck className="h-5 w-5" />
                </div>
                <div>
                  <h1 className="text-lg font-bold tracking-tight text-white leading-snug">
                    QUẢN TRỊ HỆ THỐNG
                  </h1>
                </div>
              </div>
            </div>

            <div className="p-6 sm:p-7">
              {errorMessage && (
                <div
                  role="alert"
                  className="mb-5 flex items-start gap-2.5 rounded-md border border-[#A7F3D0] bg-[#ECFDF5] p-3.5 text-[13px] text-[#05633B]"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#09a463]" />
                  <div className="flex-1 leading-relaxed">{errorMessage}</div>
                </div>
              )}

              {/* Google Sign-In Only */}
              <div className="space-y-4">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void signInWithGoogle()}
                  className="banking-btn-primary w-full"
                >
                  {isBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <svg className="h-4 w-4" viewBox="0 0 24 24" aria-hidden="true">
                      <path
                        fill="currentColor"
                        d="M21.35 11.1H12v2.92h5.35c-.23 1.52-1.74 4.46-5.35 4.46-3.22 0-5.85-2.66-5.85-5.95s2.63-5.95 5.85-5.95c1.83 0 3.06.78 3.76 1.45l2.56-2.47C16.68 4.02 14.56 3.1 12 3.1 7.03 3.1 3 7.13 3 12.1s4.03 9 9 9c5.2 0 8.64-3.65 8.64-8.8 0-.59-.06-1.04-.14-1.2z"
                      />
                    </svg>
                  )}
                  <span>{isBusy ? 'Đang xác thực...' : 'Đăng nhập bằng tài khoản Google'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
