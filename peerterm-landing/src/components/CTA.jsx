import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  animate,
  createAnimatable,
  createScope,
  onScroll,
  scrambleText,
  stagger,
  utils,
} from 'animejs';
import { ArrowUpRight, Check, Copy } from 'lucide-react';
import { trackLandingEvent, useSectionTracking } from '../utils/analytics';
import '../styles/CTA.css';

const P2PMesh3D = lazy(() => import('./P2PMesh3D'));

export default function CTA() {
  const sectionRef = useRef(null);
  const magneticRef = useRef(null);
  const copyValRef = useRef(null);
  const [copied, setCopied] = useState(false);
  const [ripples, setRipples] = useState(0);
  const [commandPulse, setCommandPulse] = useState(0);
  const rippleTrackedRef = useRef(false);

  useSectionTracking(sectionRef, 'bottom_cta');

  // Scroll-triggered entrance + magnetic CTA button
  useEffect(() => {
    const scope = createScope({ root: sectionRef }).add(() => {
      animate('.cta-reveal', {
        opacity: [0, 1],
        y: [24, 0],
        delay: stagger(75),
        duration: 700,
        ease: 'outExpo',
        autoplay: onScroll({
          target: sectionRef.current,
          enter: 'bottom-=12% top',
        }),
      });
    });

    const btn = magneticRef.current;
    let mag;
    const onMove = (e) => {
      if (!btn || !mag) return;
      const r = btn.getBoundingClientRect();
      mag.x(utils.clamp((e.clientX - (r.left + r.width / 2)) * 0.26, -12, 12));
      mag.y(utils.clamp((e.clientY - (r.top + r.height / 2)) * 0.26, -8, 8));
    };
    const onLeave = () => {
      mag?.x(0);
      mag?.y(0);
    };

    if (btn) {
      mag = createAnimatable(btn, {
        x: 260,
        y: 260,
        ease: 'out(3)',
      });
      btn.addEventListener('mousemove', onMove);
      btn.addEventListener('mouseleave', onLeave);
    }

    return () => {
      mag?.revert();
      btn?.removeEventListener('mousemove', onMove);
      btn?.removeEventListener('mouseleave', onLeave);
      scope.revert();
    };
  }, []);

  const handleMeshPulse = useCallback((originIndex) => {
    setRipples((r) => r + 1);
    if (!rippleTrackedRef.current) {
      rippleTrackedRef.current = true;
      trackLandingEvent('mesh_ripple', { origin_index: originIndex });
    }
  }, []);

  const handleCopy = () => {
    navigator.clipboard?.writeText('npx peer-term');
    trackLandingEvent('copy_command', { location: 'bottom_cta', command: 'npx peer-term' });
    setCopied(true);
    setRipples((r) => r + 1);
    setCommandPulse((c) => c + 1);

    if (copyValRef.current) {
      animate(copyValRef.current, {
        textContent: scrambleText({
          text: 'Copied: npx peer-term',
          chars: '0-9A-Za-z-_ :',
          revealRate: 65,
          settleDuration: 200,
        }),
      });
    }

    setTimeout(() => {
      setCopied(false);
      if (copyValRef.current) {
        animate(copyValRef.current, {
          textContent: scrambleText({
            text: 'npx peer-term',
            chars: 'a-z-',
            revealRate: 60,
            settleDuration: 150,
          }),
        });
      }
    }, 2000);
  };

  return (
    <section ref={sectionRef} className="section-frame cta-section">
      <div className="container">
        <div className="cta-box panel-tech cta-reveal">
          <div className="cta-copy">
            <div className="eyebrow">READY TO CONNECT</div>
            <h2 className="section-heading">Start a session in one command</h2>
            <p className="section-lead">
              Open source, zero signups, end-to-end encrypted. Drag the 3D peer topology or click
              any node to trace an encrypted pulse across the mesh.
            </p>

            <div className="cta-buttons">
              <a
                ref={magneticRef}
                href="https://peerterm.dhananjaybalekar.in/connect/"
                className="btn-signal"
                onClick={() => trackLandingEvent('cta_click', { location: 'bottom_cta', destination: '/connect/' })}
              >
                <span>Open PeerTerm Viewer</span>
                <ArrowUpRight size={16} strokeWidth={1.5} />
              </a>

              <button type="button" className="cmd-chip" onClick={handleCopy}>
                <span className="cmd-prompt">$</span>
                <span ref={copyValRef} className="cmd-val">
                  npx peer-term
                </span>
                <span className="cmd-icon">
                  {copied ? <Check size={16} strokeWidth={1.5} className="text-signal" /> : <Copy size={16} strokeWidth={1.5} />}
                </span>
              </button>
            </div>
          </div>

          <div className="mesh-scope">
            <div className="mesh-scope-meta mono" aria-hidden="true">
              <span className="mesh-scope-tag">
                <span className="mesh-scope-live" />
                P2P TOPOLOGY
              </span>
              <span className="text-signal tabular">PULSES {String(ripples).padStart(2, '0')}</span>
            </div>

            <div className="mesh-stage-wrap">
              <Suspense
                fallback={
                  <div className="mesh-3d-fallback mono">
                    <span>Initializing 3D peer topology…</span>
                  </div>
                }
              >
                <P2PMesh3D externalPulseSignal={commandPulse} onPulse={handleMeshPulse} />
              </Suspense>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
