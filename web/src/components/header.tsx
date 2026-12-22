import { MapPin, ReceiptText, User } from 'lucide-react';

import { allergenName, DIET_SHORT, rupees } from '../lib/format.ts';
import type { Profile } from '../lib/types.ts';
import { Wisp } from './ui.tsx';

// The top bar: who Genie is ordering for, and the three places the person can go.

export function Header({
  profile,
  onEditProfile,
  onOrders,
  onSignOut,
}: {
  profile: Profile;
  onEditProfile: () => void;
  onOrders: () => void;
  onSignOut: () => void;
}) {
  return (
    <header className="flex min-h-14 shrink-0 items-center gap-3 border-b border-line bg-paper px-4 lg:px-6">
      <p className="flex items-center gap-2 font-display text-title font-semibold tracking-[-0.01em]">
        <Wisp size={24} />
        <span className="max-sm:sr-only">Twiggy Genie</span>
      </p>

      {/* The rules Genie keeps to, always in view on a wide screen. */}
      <ul
        aria-label="Your profile"
        className="ml-2 hidden min-w-0 flex-1 items-center gap-2 overflow-hidden md:flex"
      >
        {profile.city && (
          <li className="inline-flex items-center gap-1 text-meta text-ink-2">
            <MapPin size={14} aria-hidden="true" />
            {profile.city}
          </li>
        )}
        <li className="chip">{DIET_SHORT[profile.diet]}</li>
        {profile.allergens.map((allergen) => (
          <li key={allergen} className="chip">
            No {allergenName(allergen)}
          </li>
        ))}
        {profile.budget !== null && <li className="chip">{rupees(profile.budget)} budget</li>}
      </ul>

      <nav aria-label="Account" className="ml-auto flex items-center gap-1">
        <button type="button" className="btn-quiet min-h-11 px-2 text-ink" onClick={onEditProfile}>
          <User size={18} aria-hidden="true" />
          <span className="md:hidden">Profile</span>
          <span className="max-md:hidden">Edit profile</span>
        </button>
        <button type="button" className="btn-quiet min-h-11 px-2 text-ink" onClick={onOrders}>
          <ReceiptText size={18} aria-hidden="true" />
          Orders
        </button>
        <button type="button" className="btn-quiet min-h-11 px-2 text-ink-2" onClick={onSignOut}>
          Sign out
        </button>
      </nav>
    </header>
  );
}
