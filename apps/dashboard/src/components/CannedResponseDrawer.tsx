import React, { useState } from 'react';
import { CannedResponse } from '../types';
import { Zap, CornerDownLeft, Plus, Trash2, X } from 'lucide-react';

interface CannedResponseDrawerProps {
  cannedResponses: CannedResponse[];
  searchQuery?: string;
  onSelect: (content: string) => void;
  onCreateCanned?: (item: { shortcut: string; title: string; content: string }) => Promise<void>;
  onDeleteCanned?: (id: string) => Promise<void>;
  onClose: () => void;
  lang?: 'my' | 'en';
}

export const CannedResponseDrawer: React.FC<CannedResponseDrawerProps> = ({
  cannedResponses,
  searchQuery = '',
  onSelect,
  onCreateCanned,
  onDeleteCanned,
  onClose,
  lang = 'my',
}) => {
  const isMy = lang !== 'en';
  const [showAddForm, setShowAddForm] = useState(false);
  const [shortcut, setShortcut] = useState('');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const cleanQ = searchQuery.trim().toLowerCase();
  const filtered = cannedResponses.filter((item) => {
    if (!cleanQ || cleanQ === '/') return true;
    return (
      item.shortcut.toLowerCase().includes(cleanQ) ||
      item.title.toLowerCase().includes(cleanQ) ||
      item.content.toLowerCase().includes(cleanQ)
    );
  });

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!shortcut.trim() || !title.trim() || !content.trim() || !onCreateCanned) return;
    setIsSaving(true);
    try {
      await onCreateCanned({
        shortcut: shortcut.trim().startsWith('/') ? shortcut.trim().toLowerCase() : `/${shortcut.trim().toLowerCase()}`,
        title: title.trim(),
        content: content.trim(),
      });
      setShortcut('');
      setTitle('');
      setContent('');
      setShowAddForm(false);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="absolute bottom-20 left-3 right-3 bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden z-20 max-h-80 flex flex-col animation-slide-up">
      <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs text-slate-500 font-medium">
        <span className="flex items-center gap-1.5 font-bold text-slate-700">
          <Zap size={13} className="text-amber-500" />
          {isMy ? `မြန်ဆန်တုံ့ပြန်မှု ဖြတ်လမ်းများ (${filtered.length})` : `Quick Replies (${filtered.length})`}
        </span>
        <div className="flex items-center gap-2">
          {onCreateCanned && (
            <button
              type="button"
              onClick={() => setShowAddForm(!showAddForm)}
              className="px-2 py-1 rounded-lg bg-blue-50 text-blue-700 hover:bg-blue-100 font-semibold flex items-center gap-1 text-[11px]"
            >
              <Plus size={12} />
              <span>{showAddForm ? (isMy ? 'ပိတ်မည်' : 'Close') : (isMy ? 'အသစ်ထည့်မည်' : 'Add New')}</span>
            </button>
          )}
          <button type="button" onClick={onClose} className="hover:text-slate-800 p-0.5">
            <X size={14} />
          </button>
        </div>
      </div>

      {showAddForm && (
        <form onSubmit={handleSave} className="p-3 bg-blue-50/50 border-b border-slate-200 space-y-2 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              required
              value={shortcut}
              onChange={(e) => setShortcut(e.target.value)}
              placeholder={isMy ? 'Shortcut (ဥပမာ /price)' : 'Shortcut (e.g. /price)'}
              className="px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg font-mono text-slate-800"
            />
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={isMy ? 'ခေါင်းစဉ် (ဥပမာ ဈေးနှုန်းစာရင်း)' : 'Title (e.g. Price List)'}
              className="px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg text-slate-800"
            />
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              required
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder={isMy ? 'အမြန်ပို့မည့် စာသားအပြည့်အစုံ...' : 'Full quick reply message...'}
              className="flex-1 px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg text-slate-800"
            />
            <button
              type="submit"
              disabled={isSaving}
              className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-bold disabled:opacity-50"
            >
              {isSaving ? '...' : isMy ? 'သိမ်းမည်' : 'Save'}
            </button>
          </div>
        </form>
      )}

      <div className="overflow-y-auto divide-y divide-slate-100 flex-1">
        {filtered.length === 0 ? (
          <div className="p-4 text-center text-xs text-slate-400">
            {isMy ? 'ကိုက်ညီသော ဖြတ်လမ်းစာသား မတွေ့ပါ' : 'No matching quick replies'}
          </div>
        ) : (
          filtered.map((item) => (
            <div
              key={item.id}
              onClick={() => onSelect(item.content)}
              className="p-3 hover:bg-blue-50/70 cursor-pointer transition-colors flex items-start justify-between gap-2 group"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 mb-1">
                  <span className="px-2 py-0.5 rounded bg-blue-100 text-blue-700 font-mono text-xs font-bold">
                    {item.shortcut}
                  </span>
                  <span className="text-xs font-bold text-slate-800 truncate">{item.title}</span>
                </div>
                <p className="text-xs text-slate-600 line-clamp-2 leading-relaxed">{item.content}</p>
              </div>
              <div className="flex items-center gap-1 shrink-0 mt-1">
                {onDeleteCanned && !item.id.startsWith('cr_') && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteCanned(item.id);
                    }}
                    className="p-1 text-slate-400 hover:text-rose-600 rounded"
                    title={isMy ? 'ဖျက်မည်' : 'Delete'}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
                <CornerDownLeft size={14} className="text-slate-400" />
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
