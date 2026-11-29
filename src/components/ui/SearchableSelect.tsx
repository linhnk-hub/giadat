import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import { normalizeVietnameseText } from '../../utils/formatters';

export interface SearchableSelectGroup {
  label: string;
  options: string[];
}

export interface SearchableSelectProps {
  id: string;
  label: string;
  value: string;
  options: string[];
  optionGroups?: SearchableSelectGroup[];
  optionSearchKeywords?: Record<string, string>;
  placeholder?: string;
  emptyOptionsHint?: string;
  clearOptionLabel?: string;
  onChange: (value: string) => void;
}

/**
 * Mobile-friendly searchable dropdown that selects from real dataset/catalog options,
 * supports accent-insensitive filtering, optional grouping, one-tap clearing, and
 * seamless manual typing when no matching entries exist.
 */
export const SearchableSelect: React.FC<SearchableSelectProps> = ({
  id,
  label,
  value,
  options,
  optionGroups,
  optionSearchKeywords,
  placeholder = 'Chọn hoặc nhập để tìm...',
  emptyOptionsHint = 'Chưa có danh sách sẵn — bạn có thể nhập thủ công.',
  clearOptionLabel = 'Tất cả / Bỏ chọn (tìm rộng hơn)',
  onChange,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
    };
  }, [isOpen]);

  const allFlatOptions = useMemo(() => {
    if (optionGroups && optionGroups.length > 0) {
      return optionGroups.flatMap((g) => g.options);
    }
    return options;
  }, [options, optionGroups]);

  const matchesQuery = (opt: string, queryNorm: string): boolean => {
    if (normalizeVietnameseText(opt).includes(queryNorm)) return true;
    const extra = optionSearchKeywords?.[opt];
    if (extra && normalizeVietnameseText(extra).includes(queryNorm)) return true;
    return false;
  };

  const isExactSelected = useMemo(() => {
    const queryNorm = normalizeVietnameseText(value).trim();
    if (!queryNorm) return false;
    return allFlatOptions.some((opt) => normalizeVietnameseText(opt) === queryNorm);
  }, [allFlatOptions, value]);

  const filteredOptions = useMemo(() => {
    const queryNorm = normalizeVietnameseText(value).trim();
    if (!queryNorm || isExactSelected) return allFlatOptions;
    return allFlatOptions.filter((opt) => matchesQuery(opt, queryNorm));
  }, [allFlatOptions, value, isExactSelected, optionSearchKeywords]);

  const filteredGroups = useMemo(() => {
    if (!optionGroups || optionGroups.length === 0) return null;
    const queryNorm = normalizeVietnameseText(value).trim();
    if (!queryNorm || isExactSelected) {
      return optionGroups.filter((g) => g.options.length > 0);
    }
    return optionGroups
      .map((g) => ({
        label: g.label,
        options: g.options.filter(
          (opt) =>
            matchesQuery(opt, queryNorm) ||
            normalizeVietnameseText(g.label).includes(queryNorm)
        ),
      }))
      .filter((g) => g.options.length > 0);
  }, [optionGroups, value, isExactSelected, optionSearchKeywords]);

  const hasExactMatch = useMemo(() => {
    const trimmed = value.trim();
    if (!trimmed) return false;
    const norm = normalizeVietnameseText(trimmed);
    return allFlatOptions.some((opt) => normalizeVietnameseText(opt) === norm);
  }, [allFlatOptions, value]);

  const handleSelect = (nextValue: string) => {
    onChange(nextValue);
    setIsOpen(false);
  };

  const handleClear = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    onChange('');
    setIsOpen(false);
    inputRef.current?.focus();
  };

  const handleToggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setIsOpen((prev) => !prev);
    if (!isOpen) {
      inputRef.current?.focus();
    }
  };

  const renderOptionButton = (opt: string) => {
    const selected =
      normalizeVietnameseText(opt) === normalizeVietnameseText(value.trim());
    return (
      <button
        key={opt}
        type="button"
        role="option"
        aria-selected={selected}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => handleSelect(opt)}
        className={`w-full px-3 py-2.5 text-left text-[13px] flex items-center justify-between gap-2 cursor-pointer transition-colors ${
          selected
            ? 'bg-[#FDF2F3] text-[#9D1D26] font-semibold'
            : 'text-[#1F2429] hover:bg-[#F6F7F8]'
        }`}
      >
        <span className="truncate">{opt}</span>
        {selected && <Check className="h-3.5 w-3.5 shrink-0 text-[#9D1D26]" />}
      </button>
    );
  };

  const hasVisibleOptions = filteredGroups
    ? filteredGroups.length > 0
    : filteredOptions.length > 0;

  return (
    <div ref={containerRef} className="relative">
      <label htmlFor={id} className="banking-label">
        {label}
      </label>

      <div className="relative flex items-center">
        <input
          ref={inputRef}
          id={id}
          type="text"
          role="combobox"
          aria-expanded={isOpen}
          aria-controls={`${id}-listbox`}
          aria-autocomplete="list"
          autoComplete="off"
          value={value}
          onFocus={() => setIsOpen(true)}
          onChange={(e) => {
            onChange(e.target.value);
            if (!isOpen) setIsOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setIsOpen(false);
            } else if (e.key === 'ArrowDown' && !isOpen) {
              setIsOpen(true);
            } else if (e.key === 'Enter' && isOpen) {
              const singleFlat = filteredGroups
                ? filteredGroups.flatMap((g) => g.options)
                : filteredOptions;
              if (singleFlat.length === 1) {
                e.preventDefault();
                handleSelect(singleFlat[0]);
              } else {
                setIsOpen(false);
              }
            }
          }}
          placeholder={placeholder}
          className="banking-input !pr-16"
        />

        <div className="absolute right-1.5 inset-y-0 flex items-center gap-0.5">
          {value.trim().length > 0 && (
            <button
              type="button"
              onClick={handleClear}
              aria-label={`Xóa ${label}`}
              title="Xóa lựa chọn"
              className="flex h-8 w-8 items-center justify-center rounded text-[#6B7280] hover:bg-[#F3F4F6] hover:text-[#1F2429] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            tabIndex={-1}
            onClick={handleToggle}
            aria-label={`Mở danh sách ${label}`}
            className="flex h-8 w-8 items-center justify-center rounded text-[#4B5563] hover:bg-[#F3F4F6] cursor-pointer"
          >
            <ChevronDown
              className={`h-4 w-4 transition-transform duration-150 ${
                isOpen ? 'rotate-180' : ''
              }`}
            />
          </button>
        </div>
      </div>

      {isOpen && (
        <div
          id={`${id}-listbox`}
          role="listbox"
          aria-label={label}
          className="absolute z-40 mt-1 w-full rounded-md border border-[#CBD2D9] bg-white shadow-lg max-h-64 overflow-y-auto overscroll-contain"
        >
          {value.trim().length > 0 && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleSelect('')}
              className="w-full px-3 py-2.5 text-left text-xs font-medium text-[#6B7280] hover:bg-[#F8F9FA] border-b border-[#E2E5E9] flex items-center gap-1.5 cursor-pointer"
            >
              <X className="h-3.5 w-3.5 shrink-0" />
              <span>{clearOptionLabel}</span>
            </button>
          )}

          {hasVisibleOptions ? (
            filteredGroups ? (
              filteredGroups.map((group) => (
                <div key={group.label} role="group" aria-label={group.label}>
                  <div className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#4B5563] bg-[#F8F9FA] border-y border-[#E2E5E9] first:border-t-0">
                    {group.label}
                  </div>
                  {group.options.map((opt) => renderOptionButton(opt))}
                </div>
              ))
            ) : (
              filteredOptions.map((opt) => renderOptionButton(opt))
            )
          ) : (
            <div className="px-3 py-2.5 text-xs text-[#6B7280]">
              {allFlatOptions.length === 0
                ? emptyOptionsHint
                : 'Không có mục khớp trong danh sách — bạn vẫn có thể giữ nguyên nội dung vừa nhập để tra cứu.'}
            </div>
          )}

          {value.trim().length > 0 && !hasExactMatch && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setIsOpen(false)}
              className="w-full px-3 py-2 text-left text-xs font-medium text-[#0B5D3F] bg-[#F2F8F5] hover:bg-[#E5F2EC] border-t border-[#D4E4DC] cursor-pointer"
            >
              Dùng giá trị nhập thủ công: &ldquo;{value.trim()}&rdquo;
            </button>
          )}
        </div>
      )}
    </div>
  );
};
