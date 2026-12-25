import { History } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { AuthScreen, type Credentials } from './components/auth-screen.tsx';
import { Composer, Conversation } from './components/conversation.tsx';
import { MenuDialog, OrdersDialog } from './components/dialogs.tsx';
import { Header } from './components/header.tsx';
import { MemoryDialog, useMemory } from './components/memory-panel.tsx';
import { ProfileEditor, type ProfileValues } from './components/profile-form.tsx';
import { OrderBar, Ticket, ticketTitle as ticketHeading } from './components/ticket.tsx';
import { LiveRegions, Modal, Wisp } from './components/ui.tsx';
import { api, getToken, setToken, whenSignedOut } from './lib/api.ts';
import { welcomeUsual } from './lib/memory.ts';
import type { Profile } from './lib/types.ts';
import { rulesInForce } from './state/order-state.ts';
import { useChat } from './state/use-chat.ts';
import { useOrder } from './state/use-order.ts';

// The whole app: who is signed in, and the one screen they use.

type Session =
  | { state: 'loading' }
  | { state: 'signed-out'; notice: string | null }
  | { state: 'signed-in'; profile: Profile };

function useOnline(): boolean {
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
}

export function App() {
  const [session, setSession] = useState<Session>(
    getToken() ? { state: 'loading' } : { state: 'signed-out', notice: null },
  );

  useEffect(() => {
    whenSignedOut(() => {
      setToken(null);
      setSession({
        state: 'signed-out',
        notice: 'You were signed out. Sign in again to continue; your draft order is saved.',
      });
    });
    if (!getToken()) return;
    api<{ profile: Profile }>('GET', '/profile').then(
      ({ profile }) => setSession({ state: 'signed-in', profile }),
      () => {
        // A token the server no longer knows was handled above; anything else also ends here.
        setToken(null);
        setSession((now) => (now.state === 'loading' ? { state: 'signed-out', notice: null } : now));
      },
    );
  }, []);

  const signIn = useCallback(async (credentials: Credentials) => {
    const { token } = await api<{ token: string }>('POST', '/auth/login', credentials);
    setToken(token);
    try {
      const { profile } = await api<{ profile: Profile }>('GET', '/profile');
      setSession({ state: 'signed-in', profile });
    } catch (error) {
      setToken(null);
      throw error;
    }
  }, []);

  const register = useCallback(async (credentials: Credentials, values: ProfileValues) => {
    const { token, profile } = await api<{ token: string; profile: Profile }>('POST', '/auth/register', {
      ...credentials,
      city: values.city,
      diet: values.diet,
      allergens: values.allergens,
      ...(values.budget === null ? {} : { budget: values.budget }),
      ...(values.address === null ? {} : { address: values.address }),
    });
    setToken(token);
    setSession({ state: 'signed-in', profile });
  }, []);

  const signOut = useCallback(() => {
    // The server forgets the token; the page forgets it whether or not that call arrives.
    void api('POST', '/auth/logout').catch(() => undefined);
    setToken(null);
    setSession({ state: 'signed-out', notice: null });
  }, []);

  if (session.state === 'loading') {
    return (
      <main className="flex h-full items-center justify-center">
        <h1 className="flex items-center gap-2 font-display text-title font-semibold">
          <Wisp size={24} />
          Twiggy Genie
        </h1>
      </main>
    );
  }
  if (session.state === 'signed-out') {
    return <AuthScreen notice={session.notice} onSignIn={signIn} onRegister={register} />;
  }
  return (
    <Shop
      // A different account starts with an empty conversation and its own order.
      key={session.profile.email}
      profile={session.profile}
      onProfile={(profile) => setSession({ state: 'signed-in', profile })}
      onSignOut={signOut}
    />
  );
}

function Shop({
  profile,
  onProfile,
  onSignOut,
}: {
  profile: Profile;
  onProfile: (profile: Profile) => void;
  onSignOut: () => void;
}) {
  // What screen readers are told: Genie's progress, changes to the order, and things that failed.
  const [status, setStatus] = useState('');
  const [orderNews, setOrderNews] = useState('');
  const [alertText, setAlertText] = useState('');

  const order = useOrder(setOrderNews, setAlertText);
  const chat = useChat(order, setStatus);
  const online = useOnline();
  const rules = rulesInForce(profile, order.state.cart);

  const [menuOf, setMenuOf] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'profile' | 'orders' | 'ticket' | 'memory' | null>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const ticketTitle = useRef<HTMLHeadingElement>(null);

  // When an order is placed, the ticket says so first: on a phone it opens, and focus goes to its title.
  const placedId = order.state.order?.order_id;
  const announced = useRef<string | undefined>(placedId);
  useEffect(() => {
    if (!placedId || placedId === announced.current) return;
    announced.current = placedId;
    if (!window.matchMedia('(min-width: 1024px)').matches) setDialog('ticket');
    else ticketTitle.current?.focus();
  }, [placedId]);

  // What Genie remembers is read on arrival, and again after an order is placed or the
  // profile is saved: both change what is remembered or whether it may be ordered.
  const memory = useMemory();
  const loadMemory = memory.load;
  // biome-ignore lint/correctness/useExhaustiveDependencies: placedId and profile are when to read again, not what is read
  useEffect(() => {
    void loadMemory();
  }, [loadMemory, placedId, profile]);

  const storedPoint = profile.location;
  const saveProfile = useCallback(
    async (values: ProfileValues) => {
      type Saved = {
        profile: Profile;
        removed_from_cart?: { name: string }[];
        delivery_point_removed?: boolean;
      };
      const { location, ...rest } = values;
      let result = await api<Saved>('PATCH', '/profile', rest);
      const removed = result.removed_from_cart ?? [];
      // The server drops a stored point that is not in the newly chosen city, and says so.
      let pointDropped = result.delivery_point_removed === true;

      // The delivery point travels on its own, and only when it was changed in the form: a
      // point the server will not take must not stop the rest of the profile from being saved.
      let pointProblem: string | null = null;
      const pointChanged = location?.lat !== storedPoint?.lat || location?.lng !== storedPoint?.lng;
      if (pointChanged) {
        try {
          result = await api<Saved>('PATCH', '/profile', { location });
          pointDropped = false;
        } catch (error) {
          pointProblem = error instanceof Error ? error.message : 'The delivery point was not saved.';
        }
      }

      onProfile(result.profile);
      const saved = pointDropped
        ? `Profile saved. Your delivery point was removed because it is not in ${result.profile.city ?? 'your city'}.`
        : 'Profile saved.';
      if (removed.length > 0) {
        setAlertText(
          `${saved} Removed from your order because it no longer fits: ${removed.map((item) => item.name).join(', ')}.`,
        );
      } else if (pointDropped) setAlertText(saved);
      else setOrderNews(saved);
      await order.refreshCart();
      return { location: result.profile.location, pointProblem };
    },
    [onProfile, order.refreshCart, storedPoint],
  );

  return (
    <div className="flex h-dvh flex-col">
      <a
        href="#composer"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-10 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2"
      >
        Skip to message box
      </a>
      <a
        href="#ticket"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-10 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 max-lg:hidden"
      >
        Skip to your order
      </a>
      <h1 className="sr-only">Twiggy Genie</h1>

      <Header
        profile={profile}
        onEditProfile={() => setDialog('profile')}
        onOrders={() => setDialog('orders')}
        onSignOut={onSignOut}
      />

      <div className="flex min-h-0 flex-1">
        <main className="flex min-w-0 flex-1 flex-col">
          <Conversation
            chat={chat}
            order={order}
            profile={profile}
            online={online}
            usual={welcomeUsual(memory.memory)}
            onOpenMenu={setMenuOf}
          />
          <OrderBar order={order} onOpen={() => setDialog('ticket')} />
          <Composer chat={chat} online={online} composerRef={composer} />
        </main>

        <aside
          id="ticket"
          aria-label="Your order"
          className="hidden w-[380px] shrink-0 overflow-y-auto border-l border-line bg-surface p-6 lg:block xl:w-[400px]"
        >
          <Ticket order={order} profile={profile} titleRef={ticketTitle} />
        </aside>
      </div>

      {/* On a phone the same ticket opens as a sheet from the order bar. */}
      <Modal open={dialog === 'ticket'} title={ticketHeading(order.state)} onClose={() => setDialog(null)}>
        <Ticket order={order} profile={profile} inSheet />
      </Modal>

      <Modal
        open={dialog === 'profile'}
        title="Your profile"
        onClose={() => setDialog(null)}
        footer={
          <button type="button" className="btn-quiet min-h-11" onClick={() => setDialog('memory')}>
            <History size={16} aria-hidden="true" />
            What Genie remembers
          </button>
        }
      >
        <ProfileEditor profile={profile} onSave={saveProfile} onDone={() => setDialog(null)} />
      </Modal>

      <MemoryDialog
        open={dialog === 'memory'}
        memory={memory}
        diet={rules.diet}
        onClose={() => setDialog(null)}
      />

      <OrdersDialog open={dialog === 'orders'} order={order} onClose={() => setDialog(null)} />

      <MenuDialog
        restaurantId={menuOf}
        order={order}
        diet={rules.diet}
        avoided={rules.avoided}
        onClose={() => setMenuOf(null)}
      />

      <LiveRegions status={status} orderNews={orderNews} alert={alertText} />
    </div>
  );
}
