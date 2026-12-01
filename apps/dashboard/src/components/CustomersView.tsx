import React, { useState, useEffect } from 'react';
import { Customer } from '../types';
import { ChannelBadge } from './ChannelBadge';
import { Search, Plus, Phone, MapPin, X, Download, Tag, CheckSquare } from 'lucide-react';
import { getApiBaseUrl } from '../lib/api-config';
import { authFetch } from '../lib/auth-fetch';

interface CustomersViewProps {
  customers: Customer[];
  lang: 'my' | 'en';
  organizationId?: string;
  onCustomerCreated?: (customer: Customer) => void;
}

export const CustomersView: React.FC<CustomersViewProps> = ({
  customers,
  lang,
  organizationId,
  onCustomerCreated,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedTag, setSelectedTag] = useState<string>('all');
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newCity, setNewCity] = useState('');
  const [newAddress, setNewAddress] = useState('');
  const [newTag, setNewTag] = useState('New Customer');
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkTagInput, setBulkTagInput] = useState('');
  const [isExporting, setIsExporting] = useState(false);
  const [isBulkTagging, setIsBulkTagging] = useState(false);

  useEffect(() => {
    if (!selectedCustomer) return;
    const updatedMatch = customers.find((c) => c.id === selectedCustomer.id);
    if (!updatedMatch) {
      setSelectedCustomer(null);
    } else if (updatedMatch !== selectedCustomer) {
      setSelectedCustomer(updatedMatch);
    }
  }, [customers]);

  const isMy = lang === 'my';

  const filtered = customers.filter((c) => {
    const matchesSearch =
      (c.name && c.name.toLowerCase().includes(searchTerm.toLowerCase())) ||
      (c.phone && c.phone.includes(searchTerm)) ||
      (c.address && c.address.toLowerCase().includes(searchTerm.toLowerCase()));

    const tags = Array.isArray(c.tags) ? c.tags : [];
    const matchesTag = selectedTag === 'all' || tags.includes(selectedTag);
    return matchesSearch && matchesTag;
  });

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) {
      setSaveError(isMy ? 'ဝယ်သူအမည် ထည့်သွင်းပါ' : 'Customer name is required');
      return;
    }
    setIsSaving(true);
    setSaveError(null);
    try {
      const res = await authFetch(`${getApiBaseUrl()}/api/v1/chat/customers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          organizationId,
          name: newName.trim(),
          phone: newPhone.trim(),
          city: newCity.trim(),
          address: newAddress.trim(),
          tags: [newTag],
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'Failed to add customer');
      }
      if (json.data) {
        onCustomerCreated?.(json.data);
      }
      setNewName('');
      setNewPhone('');
      setNewCity('');
      setNewAddress('');
      setShowAddModal(false);
    } catch (err: any) {
      setSaveError(err?.message || 'Could not save customer');
    } finally {
      setIsSaving(false);
    }
  };

  const handleExportCsv = async () => {
    setIsExporting(true);
    try {
      let csvText = '';
      try {
        const res = await authFetch(
          `${getApiBaseUrl()}/api/v1/chat/customers/export?organizationId=${encodeURIComponent(organizationId || '')}&tag=${encodeURIComponent(selectedTag)}`
        );
        if (res.ok) {
          csvText = await res.text();
        }
      } catch {}

      if (!csvText) {
        const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
        const header = ['Name', 'Phone', 'City', 'Address', 'Tags', 'Orders', 'TotalSpentMMK', 'Channels'].join(',');
        const rows = filtered.map((c) =>
          [
            esc(c.name || ''),
            esc(c.phone || ''),
            esc(c.city || ''),
            esc(c.address || ''),
            esc((Array.isArray(c.tags) ? c.tags : []).join('; ')),
            c.totalOrders ?? 0,
            c.totalSpentMmk ?? 0,
            esc((c.identities || []).map((i) => i.channelType).join('; ')),
          ].join(',')
        );
        csvText = `\uFEFF${header}\n${rows.join('\n')}`;
      }

      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chatechat-customers-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } finally {
      setIsExporting(false);
    }
  };

  const handleBulkTag = async (tagToApply: string, action: 'add' | 'remove' = 'add') => {
    const cleanTag = tagToApply.trim();
    if (!cleanTag || selectedIds.length === 0) return;
    setIsBulkTagging(true);
    try {
      await authFetch(`${getApiBaseUrl()}/api/v1/chat/customers/bulk-tag`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          organizationId,
          customerIds: selectedIds,
          tag: cleanTag,
          action,
        }),
      });
      setBulkTagInput('');
      setSelectedIds([]);
      // Trigger parent refresh notice if needed via reload or optimistic update
    } finally {
      setIsBulkTagging(false);
    }
  };

  const toggleSelectId = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  return (
    <div className="flex-1 bg-slate-50 flex overflow-hidden">
      {/* Customer Directory Table */}
      <div className="flex-1 flex flex-col border-r border-slate-200 bg-white overflow-hidden">
        {/* Header Bar */}
        <div className="p-6 border-b border-slate-200 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold text-slate-900">
              {isMy ? 'ဝယ်သူမှတ်တမ်း စီမံခန့်ခွဲမှု (Customer CRM)' : 'Customer Directory & CRM'}
            </h1>
            <p className="text-xs text-slate-500 mt-1">
              {isMy
                ? 'လူမှုကွန်ရက်ပေါင်းစုံမှ ချိတ်ဆက်မေးမြန်းထားသော ဖောက်သည်အချက်အလက်များ'
                : 'Unified customer profiles merged across Messenger, Viber, Telegram, and TikTok'}
            </p>
          </div>

          <div className="flex items-center gap-2 self-start md:self-auto flex-wrap">
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={isExporting}
              className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow-sm transition-colors disabled:opacity-50"
            >
              <Download size={15} />
              <span>{isExporting ? 'Exporting...' : 'Excel / CSV Export'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setSaveError(null);
                setShowAddModal(true);
              }}
              className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold flex items-center gap-2 shadow-sm transition-colors"
            >
              <Plus size={16} />
              <span>{isMy ? 'ဝယ်သူအသစ် ထည့်သွင်းရန်' : 'Add New Customer'}</span>
            </button>
          </div>
        </div>

        {/* Bulk Tagging Bar when rows selected */}
        {selectedIds.length > 0 && (
          <div className="px-4 py-2.5 bg-blue-50 border-b border-blue-200 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-bold text-blue-900 flex items-center gap-1.5">
              <CheckSquare size={14} />
              <span>{isMy ? `${selectedIds.length} ဦး ရွေးချယ်ထားသည်` : `${selectedIds.length} selected`}</span>
            </span>
            <div className="flex items-center gap-1.5 flex-wrap">
              {['VIP', 'Wholesale', 'KPay Regular'].map((tag) => (
                <button
                  key={tag}
                  type="button"
                  disabled={isBulkTagging}
                  onClick={() => handleBulkTag(tag, 'add')}
                  className="px-2.5 py-1 rounded-lg bg-white border border-blue-200 text-blue-700 font-semibold hover:bg-blue-100"
                >
                  + {tag}
                </button>
              ))}
              <input
                type="text"
                value={bulkTagInput}
                onChange={(e) => setBulkTagInput(e.target.value)}
                placeholder={isMy ? 'Tag အသစ်...' : 'New tag...'}
                className="px-2 py-1 bg-white border border-blue-200 rounded-lg text-xs w-28"
              />
              <button
                type="button"
                disabled={isBulkTagging || !bulkTagInput.trim()}
                onClick={() => handleBulkTag(bulkTagInput, 'add')}
                className="px-2.5 py-1 rounded-lg bg-blue-600 text-white font-semibold disabled:opacity-50 flex items-center gap-1"
              >
                <Tag size={12} />
                <span>{isMy ? 'ထည့်မည်' : 'Add'}</span>
              </button>
            </div>
          </div>
        )}

        {/* Filters & Search */}
        <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="absolute left-3 top-2.5 text-slate-400" size={16} />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder={isMy ? 'အမည်၊ ဖုန်းနံပါတ်၊ လိပ်စာဖြင့် ရှာရန်...' : 'Search by name, phone, address...'}
              className="w-full pl-9 pr-4 py-2 bg-white border border-slate-200 rounded-lg text-xs outline-none focus:ring-2 focus:ring-blue-500/20 text-slate-800"
            />
          </div>

          <div className="flex items-center gap-1.5 text-xs">
            {['all', 'VIP', 'KPay Regular', 'Wholesale', 'New Customer'].map((tag) => (
              <button
                key={tag}
                onClick={() => setSelectedTag(tag)}
                className={`px-3 py-1.5 rounded-lg font-medium transition-colors ${
                  selectedTag === tag
                    ? 'bg-blue-600 text-white font-bold'
                    : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
                }`}
              >
                {tag === 'all' ? (isMy ? 'အားလုံး' : 'All') : tag}
              </button>
            ))}
          </div>
        </div>

        {/* Customer List Table */}
        <div className="flex-1 overflow-x-auto overflow-y-auto">
          <table className="w-full text-left text-xs min-w-[550px]">
            <thead className="bg-slate-100/70 text-slate-500 uppercase font-semibold border-b border-slate-200 sticky top-0">
              <tr>
                <th className="py-3 px-3 w-8"></th>
                <th className="py-3 px-4">{isMy ? 'ဝယ်သူအမည်' : 'Customer'}</th>
                <th className="py-3 px-4">{isMy ? 'ဖုန်းနံပါတ်' : 'Phone'}</th>
                <th className="py-3 px-4">{isMy ? 'ချိတ်ဆက်ချန်နယ်' : 'Channels'}</th>
                <th className="py-3 px-4">{isMy ? 'လိပ်စာ' : 'Address'}</th>
                <th className="py-3 px-4 text-center">{isMy ? 'အော်ဒါအရေအတွက်' : 'Orders'}</th>
                <th className="py-3 px-4 text-right">{isMy ? 'စုစုပေါင်းသုံးငွေ' : 'Total Spent'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map((c) => {
                const isSelected = selectedCustomer?.id === c.id;
                const isChecked = selectedIds.includes(c.id);
                return (
                  <tr
                    key={c.id}
                    onClick={() => setSelectedCustomer(c)}
                    className={`cursor-pointer transition-colors ${
                      isSelected ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                    }`}
                  >
                    <td className="py-3.5 px-3" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => toggleSelectId(c.id)}
                        className="w-3.5 h-3.5 rounded border-slate-300 text-blue-600"
                      />
                    </td>
                    <td className="py-3.5 px-4 flex items-center gap-3">
                      <div className="w-8 h-8 rounded-full bg-slate-200 text-slate-700 flex items-center justify-center font-bold text-xs">
                        {c.name ? c.name.slice(0, 2).toUpperCase() : 'CU'}
                      </div>
                      <div>
                        <div className="font-semibold text-slate-900">
                          {c.name || (isMy ? 'ဧည့်သည်ဝယ်သူ' : 'Guest Customer')}
                        </div>
                        <div className="flex gap-1 mt-0.5 flex-wrap">
                          {(Array.isArray(c.tags) ? c.tags : []).map((t) => (
                            <span key={t} className="text-[10px] bg-slate-100 text-slate-600 px-1.5 py-0.2 rounded">
                              {t}
                            </span>
                          ))}
                        </div>
                      </div>
                    </td>
                    <td className="py-3.5 px-4 font-mono text-slate-700">{c.phone || '-'}</td>
                    <td className="py-3.5 px-4">
                      <div className="flex items-center gap-1">
                        {c.identities && c.identities.length > 0 ? (
                          c.identities.map((id) => <ChannelBadge key={id.id} channel={id.channelType} />)
                        ) : (
                          <span className="text-slate-400">-</span>
                        )}
                      </div>
                    </td>
                    <td className="py-3.5 px-4 text-slate-600 max-w-xs truncate">{c.address || '-'}</td>
                    <td className="py-3.5 px-4 text-center font-semibold text-slate-800">{c.totalOrders ?? 0}</td>
                    <td className="py-3.5 px-4 text-right font-bold text-blue-600">
                      {(c.totalSpentMmk ?? 0).toLocaleString()} MMK
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Selected Customer Details Drawer */}
      {selectedCustomer && (
        <>
          {/* Desktop Sidebar (lg and above) */}
          <aside className="hidden lg:flex w-80 bg-white border-l border-slate-200 p-6 flex-col h-full overflow-y-auto space-y-6">
            <div className="flex justify-between items-center pb-2 border-b border-slate-100">
              <span className="font-bold text-xs text-slate-400 uppercase tracking-wider">
                {isMy ? 'ဝယ်သူ အသေးစိတ်' : 'Customer Details'}
              </span>
              <button
                onClick={() => setSelectedCustomer(null)}
                className="text-xs text-slate-400 hover:text-slate-600 px-2 py-0.5 rounded hover:bg-slate-100"
              >
                ✕
              </button>
            </div>
            <div className="text-center pb-4 border-b border-slate-100">
              <div className="w-16 h-16 rounded-full bg-blue-100 text-blue-700 font-bold text-xl flex items-center justify-center mx-auto mb-3">
                {selectedCustomer.name ? selectedCustomer.name.slice(0, 2).toUpperCase() : 'CU'}
              </div>
              <h2 className="text-base font-bold text-slate-900">
                {selectedCustomer.name || (isMy ? 'ဧည့်သည်ဝယ်သူ' : 'Guest Customer')}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {selectedCustomer.phone || (isMy ? 'ဖုန်းနံပါတ် မရှိပါ' : 'No phone number')}
              </p>
            </div>

            <div className="space-y-3 text-xs">
              <h3 className="font-bold text-slate-400 uppercase tracking-wider">
                {isMy ? 'ဆက်သွယ်ရန်' : 'Contact Information'}
              </h3>
              <div className="flex items-center gap-2.5 text-slate-700">
                <Phone size={14} className="text-slate-400" />
                <span>{selectedCustomer.phone || (isMy ? 'ဖုန်းနံပါတ် မရှိပါ' : 'No phone number')}</span>
              </div>
              <div className="flex items-start gap-2.5 text-slate-700">
                <MapPin size={14} className="text-slate-400 mt-0.5" />
                <span className="leading-relaxed">
                  {selectedCustomer.address
                    ? `${selectedCustomer.address}${selectedCustomer.city ? `, ${selectedCustomer.city}` : ''}`
                    : isMy
                    ? 'လိပ်စာ မဖြည့်ရသေးပါ'
                    : 'No address provided'}
                </span>
              </div>
            </div>

            <div className="space-y-3 text-xs">
              <h3 className="font-bold text-slate-400 uppercase tracking-wider">
                {isMy ? 'အော်ဒါနှင့် သုံးစွဲငွေ' : 'Spending & Orders'}
              </h3>
              <div className="grid grid-cols-2 gap-2 text-center">
                <div className="p-3 bg-slate-50 rounded-xl border border-slate-100">
                  <span className="text-[11px] text-slate-500">{isMy ? 'အော်ဒါ' : 'Orders'}</span>
                  <p className="text-base font-bold text-slate-800 mt-0.5">
                    {selectedCustomer.totalOrders ?? 0}{isMy ? ' ခု' : ''}
                  </p>
                </div>
                <div className="p-3 bg-slate-50 rounded-xl border border-slate-100">
                  <span className="text-[11px] text-slate-500">{isMy ? 'သုံးစွဲငွေ' : 'Total Spent'}</span>
                  <p className="text-xs font-bold text-blue-600 mt-1">
                    {(selectedCustomer.totalSpentMmk ?? 0).toLocaleString()} MMK
                  </p>
                </div>
              </div>
            </div>

            <div className="space-y-3 text-xs">
              <h3 className="font-bold text-slate-400 uppercase tracking-wider">
                {isMy ? 'ချိတ်ဆက်ထားသော ချန်နယ်များ' : 'Linked Social Accounts'}
              </h3>
              <div className="space-y-2">
                {selectedCustomer.identities?.map((id) => (
                  <div key={id.id} className="p-2.5 rounded-lg bg-slate-50 border border-slate-100 flex items-center justify-between">
                    <ChannelBadge channel={id.channelType} showLabel />
                    <span className="font-mono text-slate-500">{id.externalUsername || id.externalId}</span>
                  </div>
                ))}
              </div>
            </div>
          </aside>

          {/* Mobile Bottom Slide-up Drawer (smaller than lg) */}
          <div className="fixed inset-0 z-50 lg:hidden flex flex-col justify-end">
            <div
              className="fixed inset-0 bg-black/60 backdrop-blur-xs"
              onClick={() => setSelectedCustomer(null)}
            />
            <div className="relative z-10 w-full bg-white rounded-t-3xl max-h-[85vh] p-6 overflow-y-auto space-y-5 shadow-2xl">
              <div className="flex justify-between items-center pb-3 border-b border-slate-100">
                <span className="font-bold text-sm text-slate-800">
                  {isMy ? 'ဝယ်သူ အသေးစိတ်' : 'Customer Details'}
                </span>
                <button
                  onClick={() => setSelectedCustomer(null)}
                  className="px-3 py-1 bg-slate-100 hover:bg-slate-200 rounded-lg text-xs font-bold text-slate-700"
                >
                  {isMy ? '✕ ပိတ်မည်' : '✕ Close'}
                </button>
              </div>

              <div className="text-center pb-3 border-b border-slate-100">
                <div className="w-14 h-14 rounded-full bg-blue-100 text-blue-700 font-bold text-lg flex items-center justify-center mx-auto mb-2">
                  {selectedCustomer.name ? selectedCustomer.name.slice(0, 2).toUpperCase() : 'CU'}
                </div>
                <h2 className="text-base font-bold text-slate-900">
                  {selectedCustomer.name || (isMy ? 'ဧည့်သည်ဝယ်သူ' : 'Guest Customer')}
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {selectedCustomer.phone || (isMy ? 'ဖုန်းနံပါတ် မရှိပါ' : 'No phone number')}
                </p>
              </div>

              <div className="space-y-2 text-xs">
                <h3 className="font-bold text-slate-400 uppercase tracking-wider">
                  {isMy ? 'ဆက်သွယ်ရန်' : 'Contact Information'}
                </h3>
                <div className="flex items-center gap-2.5 text-slate-700">
                  <Phone size={14} className="text-slate-400" />
                  <span>{selectedCustomer.phone || (isMy ? 'ဖုန်းနံပါတ် မရှိပါ' : 'No phone number')}</span>
                </div>
                <div className="flex items-start gap-2.5 text-slate-700">
                  <MapPin size={14} className="text-slate-400 mt-0.5" />
                  <span className="leading-relaxed">
                    {selectedCustomer.address
                      ? `${selectedCustomer.address}${selectedCustomer.city ? `, ${selectedCustomer.city}` : ''}`
                      : isMy
                      ? 'လိပ်စာ မဖြည့်ရသေးပါ'
                      : 'No address provided'}
                  </span>
                </div>
              </div>

              <div className="space-y-2 text-xs">
                <h3 className="font-bold text-slate-400 uppercase tracking-wider">
                  {isMy ? 'အော်ဒါနှင့် သုံးစွဲငွေ' : 'Spending & Orders'}
                </h3>
                <div className="grid grid-cols-2 gap-2 text-center">
                  <div className="p-3 bg-slate-50 rounded-xl border border-slate-100">
                    <span className="text-[11px] text-slate-500">{isMy ? 'အော်ဒါ' : 'Orders'}</span>
                    <p className="text-base font-bold text-slate-800 mt-0.5">
                      {selectedCustomer.totalOrders ?? 0}{isMy ? ' ခု' : ''}
                    </p>
                  </div>
                  <div className="p-3 bg-slate-50 rounded-xl border border-slate-100">
                    <span className="text-[11px] text-slate-500">{isMy ? 'သုံးစွဲငွေ' : 'Total Spent'}</span>
                    <p className="text-xs font-bold text-blue-600 mt-1">
                      {(selectedCustomer.totalSpentMmk ?? 0).toLocaleString()} MMK
                    </p>
                  </div>
                </div>
              </div>

              <div className="space-y-2 text-xs">
                <h3 className="font-bold text-slate-400 uppercase tracking-wider">
                  {isMy ? 'ချိတ်ဆက်ထားသော ချန်နယ်များ' : 'Linked Social Accounts'}
                </h3>
                <div className="space-y-2">
                  {selectedCustomer.identities?.map((id) => (
                    <div key={id.id} className="p-2.5 rounded-lg bg-slate-50 border border-slate-100 flex items-center justify-between">
                      <ChannelBadge channel={id.channelType} showLabel />
                      <span className="font-mono text-slate-500">{id.externalUsername || id.externalId}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h2 className="text-sm font-bold text-slate-900">
                {isMy ? 'ဝယ်သူအသစ် ထည့်သွင်းရန်' : 'Add New Customer'}
              </h2>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X size={16} />
              </button>
            </div>

            {saveError && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs">
                {saveError}
              </div>
            )}

            <form onSubmit={handleCreateCustomer} className="space-y-3 text-xs">
              <div>
                <label className="block text-slate-600 font-semibold mb-1">
                  {isMy ? 'ဝယ်သူအမည် *' : 'Customer Name *'}
                </label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="ဥပမာ: မမေသူ"
                  className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-blue-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 font-semibold mb-1">
                    {isMy ? 'ဖုန်းနံပါတ်' : 'Phone'}
                  </label>
                  <input
                    type="text"
                    value={newPhone}
                    onChange={(e) => setNewPhone(e.target.value)}
                    placeholder="09xxxxxxxxx"
                    className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-blue-500 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 font-semibold mb-1">
                    {isMy ? 'မြို့/မြို့နယ်' : 'City / Township'}
                  </label>
                  <input
                    type="text"
                    value={newCity}
                    onChange={(e) => setNewCity(e.target.value)}
                    placeholder="ရန်ကုန်"
                    className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-slate-600 font-semibold mb-1">
                  {isMy ? 'ပို့ဆောင်ရမည့် လိပ်စာ' : 'Delivery Address'}
                </label>
                <input
                  type="text"
                  value={newAddress}
                  onChange={(e) => setNewAddress(e.target.value)}
                  placeholder="လိပ်စာအပြည့်အစုံ"
                  className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-blue-500"
                />
              </div>

              <div>
                <label className="block text-slate-600 font-semibold mb-1">Tag</label>
                <select
                  value={newTag}
                  onChange={(e) => setNewTag(e.target.value)}
                  className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-blue-500"
                >
                  <option value="New Customer">New Customer</option>
                  <option value="VIP">VIP</option>
                  <option value="KPay Regular">KPay Regular</option>
                  <option value="Wholesale">Wholesale</option>
                </select>
              </div>

              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold"
                >
                  {isMy ? 'မလုပ်တော့ပါ' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold disabled:opacity-50"
                >
                  {isSaving ? (isMy ? 'သိမ်းနေသည်...' : 'Saving...') : isMy ? 'သိမ်းဆည်းမည်' : 'Save Customer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
