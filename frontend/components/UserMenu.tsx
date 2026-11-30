'use client';

import { useState, useRef, useEffect } from 'react';
import { User, LogOut, ChevronDown, Settings, Bookmark } from 'lucide-react';
import Link from 'next/link';
import { useAuth } from './AuthProvider';
import { ProfileSettingsModal } from './ProfileSettingsModal';

interface UserMenuProps {
    onLoginClick: () => void;
}

export function UserMenu({ onLoginClick }: UserMenuProps) {
    const { user, loading, signOut, isGuest } = useAuth();
    const [isOpen, setIsOpen] = useState(false);
    const [showProfileSettings, setShowProfileSettings] = useState(false);
    const [profileName, setProfileName] = useState<string | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const fetchedProfileUserIdRef = useRef<string | null>(null);

    // 会话级缓存，避免每次页面加载都请求 /api/profile
    useEffect(() => {
        if (!user || isGuest) return;
        if (fetchedProfileUserIdRef.current === user.id) return;
        fetchedProfileUserIdRef.current = user.id;

        const cacheKey = `profile-name:${user.id}`;
        try {
            const cached = sessionStorage.getItem(cacheKey);
            if (cached) {
                setProfileName(cached);
                return;
            }
        } catch {
            // sessionStorage 不可用时直接走请求
        }

        fetch('/api/profile')
            .then(res => res.json())
            .then(data => {
                if (data.profile?.name) {
                    setProfileName(data.profile.name);
                    try {
                        sessionStorage.setItem(cacheKey, data.profile.name);
                    } catch {
                        // ignore
                    }
                }
            })
            .catch(err => console.error('Failed to load profile name:', err));
    }, [user, isGuest]);

    // 点击外部关闭菜单
    useEffect(() => {
        function handleClickOutside(event: MouseEvent) {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
                setIsOpen(false);
            }
        }
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    if (loading) {
        return (
            <div className="w-8 h-8 rounded-full bg-slate-200 animate-pulse" />
        );
    }

    if (!user || isGuest) {
        return (
            <div className="flex items-center gap-4">
                <button
                    onClick={onLoginClick}
                    className={`flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg transition-colors ${isGuest
                        ? 'text-slate-700 bg-slate-200 hover:bg-slate-300'
                        : 'text-white bg-indigo-600 hover:bg-indigo-700'
                        }`}
                >
                    <User className="w-4 h-4" />
                    {isGuest ? '游客模式' : '登录'}
                </button>
            </div>
        );
    }

    const avatarUrl = user.user_metadata?.avatar_url;
    const displayName = profileName || user.user_metadata?.name || user.email?.split('@')[0] || '用用户';

    return (
        <div className="flex items-center gap-4">
            <div className="relative" ref={menuRef}>
                <button
                    onClick={() => setIsOpen(!isOpen)}
                    className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-100 hover:bg-slate-200 transition-colors"
                >
                    {avatarUrl ? (
                        <img
                            src={avatarUrl}
                            alt={displayName}
                            className="w-7 h-7 rounded-full object-cover"
                        />
                    ) : (
                        <div className="w-7 h-7 rounded-full bg-indigo-500 flex items-center justify-center text-white text-sm font-medium">
                            {displayName[0].toUpperCase()}
                        </div>
                    )}
                    <span className="text-sm font-medium text-slate-700 max-w-[100px] truncate">
                        {displayName}
                    </span>
                    <ChevronDown className={`w-4 h-4 text-slate-400 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
                </button>

                {/* Dropdown Menu */}
                {isOpen && (
                    <div className="absolute right-0 mt-2 w-48 bg-white rounded-xl shadow-lg border border-slate-100 py-2 animate-in fade-in slide-in-from-top-2 duration-150 z-50">
                        <div className="px-4 py-2 border-b border-slate-100">
                            <p className="text-sm font-medium text-slate-900 truncate">{displayName}</p>
                            <p className="text-xs text-slate-500 truncate">{user.email}</p>
                        </div>

                        <button
                            onClick={() => {
                                setIsOpen(false);
                                setShowProfileSettings(true);
                            }}
                            className="w-full flex items-center gap-3 px-4 py-2.5 text-sm text-slate-700 hover:bg-slate-50 transition-colors"
                        >
                            <Settings className="w-4 h-4 text-slate-400" />
                            个人资料
                        </button>

                        <Link
                            href="/saved"
                            onClick={() => setIsOpen(false)}
                            className="w-full flex items-center gap-3 px-4 py-2.5 text-sm text-slate-700 hover:bg-slate-50 transition-colors"
                        >
                            <Bookmark className="w-4 h-4 text-slate-400" />
                            我的收藏
                        </Link>

                        <button
                            onClick={() => {
                                setIsOpen(false);
                                signOut();
                            }}
                            className="w-full flex items-center gap-3 px-4 py-2.5 text-sm text-slate-700 hover:bg-slate-50 transition-colors"
                        >
                            <LogOut className="w-4 h-4 text-slate-400" />
                            退出登录
                        </button>
                    </div>
                )}
            </div>

            {/* Profile Settings Modal */}
            <ProfileSettingsModal
                isOpen={showProfileSettings}
                onClose={() => setShowProfileSettings(false)}
            />
        </div>
    );
}
