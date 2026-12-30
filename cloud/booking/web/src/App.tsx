import { lazy, Suspense, useEffect } from 'react';
import { AddClinicPage } from './components/AddClinicPage';
import { SiteFooter, SiteHeader } from './components/Chrome';
import { ClinicPage } from './components/ClinicPage';
import { FindPage } from './components/FindPage';
import { ListedPage } from './components/ListedPage';
import { LoginPage } from './components/LoginPage';
import { PrivacyPage } from './components/PrivacyPage';
import { VisitPage } from './components/VisitPage';
import { VisitsPage } from './components/VisitsPage';
import { usePlace } from './navigation';

// Staff only, so it is not part of what patients download.
const ReviewPage = lazy(() => import('./components/ReviewPage').then((m) => ({ default: m.ReviewPage })));
const PAGES = ['booking', 'visits', 'privacy', 'clinic', 'review', 'login'];

/** `/`, `/<clinic>`, `/booking/<ref>`, `/visits` (and `/booking`), `/privacy`, `/clinic/add`, `/clinic/<id>`, `/review`, `/login`. */
export function App() {
    const place = usePlace();
    const [, first = '', second, third] = place.path.split('/');
    const clinic = first && !PAGES.includes(first) ? decodeURIComponent(first) : null;

    useEffect(() => {
        if (!first) document.title = 'NalamBook · Book a clinic visit';
    }, [first]);

    return (
        <div className="flex min-h-dvh flex-col">
            <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-[6px] focus:bg-surface focus:px-3 focus:py-2">
                Skip to content
            </a>
            {first === 'review' ? (
                <Suspense fallback={<p role="status" className="p-5 text-muted">Loading…</p>}><ReviewPage /></Suspense>
            ) : clinic ? (
                <ClinicPage key={clinic} slug={clinic} place={place} />
            ) : (
                <>
                    <SiteHeader />
                    <main id="main" className="flex-1">
                        {first === 'booking' && second ? <VisitPage key={second} reference={decodeURIComponent(second)} />
                            : first === 'booking' || first === 'visits' ? <VisitsPage />
                                : first === 'login' ? <LoginPage />
                                    : first === 'privacy' ? <PrivacyPage />
                                    : first === 'clinic' && second === 'add' ? <AddClinicPage />
                                        : first === 'clinic' && second ? <ListedPage key={`${second}/${third ?? ''}`} id={decodeURIComponent(second)} action={third} />
                                            : <FindPage />}
                    </main>
                </>
            )}
            {first !== 'review' && <SiteFooter />}
        </div>
    );
}
