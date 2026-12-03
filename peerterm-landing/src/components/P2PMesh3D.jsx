import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';

const NODE_COUNT = 44;
const GLOBE_RADIUS = 1.54;
const NEIGHBOR_LINK_THRESHOLD = 1.05;
const MAX_PACKET_POOL = 96;

const COLOR_NODE_IDLE = new THREE.Color('#3b4459');
const COLOR_NODE_RELAY_IDLE = new THREE.Color('#6b532c');
const COLOR_NODE_ACTIVE = new THREE.Color('#34d399');
const COLOR_NODE_PEAK = new THREE.Color('#a7f3d0');
const COLOR_NODE_RELAY = new THREE.Color('#f59e0b');
const COLOR_EDGE_BASE = new THREE.Color('#212838');
const COLOR_EDGE_HOVER = new THREE.Color('#3b6e5c');
const COLOR_EDGE_ACTIVE = new THREE.Color('#34d399');
const COLOR_EDGE_RELAY = new THREE.Color('#f59e0b');

function buildFibonacciNodes(count, radius) {
  const nodes = [];
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = goldenAngle * i;

    const pos = new THREE.Vector3(
      Math.cos(theta) * r * radius,
      y * radius,
      Math.sin(theta) * r * radius
    );

    const isRelay = i % 7 === 3;
    nodes.push({
      id: i,
      pos,
      isRelay,
      rtt: isRelay ? (18 + (i % 9) * 1.7).toFixed(1) : (2.8 + (i % 7) * 0.9).toFixed(1),
      pulse: 0,
      scale: 1,
      neighbors: [],
      edgeIndices: [],
    });
  }

  return nodes;
}

function buildMeshEdges(nodes) {
  const edges = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const dist = nodes[i].pos.distanceTo(nodes[j].pos);
      if (dist <= NEIGHBOR_LINK_THRESHOLD) {
        const edgeIdx = edges.length;
        edges.push({ a: i, b: j, pulse: 0, isRelay: nodes[i].isRelay || nodes[j].isRelay });
        nodes[i].neighbors.push({ node: j, edge: edgeIdx });
        nodes[j].neighbors.push({ node: i, edge: edgeIdx });
        nodes[i].edgeIndices.push(edgeIdx);
        nodes[j].edgeIndices.push(edgeIdx);
      }
    }
  }
  return edges;
}

function computeHopWaves(nodes, originIndex) {
  const distances = new Array(nodes.length).fill(Infinity);
  const queue = [originIndex];
  distances[originIndex] = 0;

  let head = 0;
  while (head < queue.length) {
    const curr = queue[head++];
    const nextDist = distances[curr] + 1;
    for (const { node: nb } of nodes[curr].neighbors) {
      if (distances[nb] > nextDist) {
        distances[nb] = nextDist;
        queue.push(nb);
      }
    }
  }

  return distances;
}

export default function P2PMesh3D({ externalPulseSignal = 0, onPulse }) {
  const mountRef = useRef(null);
  const triggerWaveRef = useRef(null);
  const rotateByRef = useRef(null);
  const onPulseRef = useRef(onPulse);
  onPulseRef.current = onPulse;

  const [hoveredNode, setHoveredNode] = useState(null);
  const [webglError, setWebglError] = useState(false);

  // Trigger a center-facing pulse when parent requests one (e.g. copy button clicked)
  const prevSignalRef = useRef(externalPulseSignal);
  useEffect(() => {
    if (externalPulseSignal !== prevSignalRef.current) {
      prevSignalRef.current = externalPulseSignal;
      triggerWaveRef.current?.(null, true);
    }
  }, [externalPulseSignal]);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch {
      setWebglError(true);
      return;
    }

    const initialWidth = Math.max(container.clientWidth, 280);
    const initialHeight = Math.max(container.clientHeight, 260);
    const initialAspect = initialWidth / initialHeight;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(initialWidth, initialHeight);
    renderer.setClearColor(0x000000, 0);
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, initialAspect, 0.1, 30);
    camera.position.set(0, 0, initialAspect < 1 ? 5.15 / initialAspect : 5.15);

    const globeGroup = new THREE.Group();
    globeGroup.rotation.x = 0.24;
    globeGroup.rotation.y = -0.5;
    scene.add(globeGroup);

    // Subtle dark inner core to softly occlude far-side clutter
    const coreGeo = new THREE.SphereGeometry(GLOBE_RADIUS * 0.91, 28, 28);
    const coreMat = new THREE.MeshBasicMaterial({
      color: 0x07080d,
      transparent: true,
      opacity: 0.72,
    });
    const coreMesh = new THREE.Mesh(coreGeo, coreMat);
    globeGroup.add(coreMesh);

    // Precision geodesic wireframe shell
    const wireGeo = new THREE.IcosahedronGeometry(GLOBE_RADIUS * 0.985, 2);
    const wireframe = new THREE.WireframeGeometry(wireGeo);
    const wireMat = new THREE.LineBasicMaterial({
      color: 0x262d3d,
      transparent: true,
      opacity: 0.3,
    });
    const wireSegments = new THREE.LineSegments(wireframe, wireMat);
    globeGroup.add(wireSegments);

    // Build peer nodes & edges
    const nodes = buildFibonacciNodes(NODE_COUNT, GLOBE_RADIUS);
    const edges = buildMeshEdges(nodes);

    // Instanced mesh for peer nodes
    const nodeGeo = new THREE.OctahedronGeometry(0.056, 0);
    const nodeMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const nodeMesh = new THREE.InstancedMesh(nodeGeo, nodeMat, nodes.length);
    nodeMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    globeGroup.add(nodeMesh);

    // Invisible larger hit spheres for forgiving raycasting
    const hitGeo = new THREE.SphereGeometry(0.145, 8, 8);
    const hitMat = new THREE.MeshBasicMaterial({ visible: false });
    const hitMesh = new THREE.InstancedMesh(hitGeo, hitMat, nodes.length);
    const dummy = new THREE.Object3D();
    for (let i = 0; i < nodes.length; i++) {
      dummy.position.copy(nodes[i].pos);
      dummy.scale.setScalar(1);
      dummy.updateMatrix();
      nodeMesh.setMatrixAt(i, dummy.matrix);
      hitMesh.setMatrixAt(i, dummy.matrix);
      nodeMesh.setColorAt(i, nodes[i].isRelay ? COLOR_NODE_RELAY_IDLE : COLOR_NODE_IDLE);
    }
    nodeMesh.instanceMatrix.needsUpdate = true;
    if (nodeMesh.instanceColor) nodeMesh.instanceColor.needsUpdate = true;
    hitMesh.instanceMatrix.needsUpdate = true;
    globeGroup.add(hitMesh);

    // Dynamic P2P edges with per-vertex colors
    const edgePositions = new Float32Array(edges.length * 2 * 3);
    const edgeColors = new Float32Array(edges.length * 2 * 3);
    for (let i = 0; i < edges.length; i++) {
      const a = nodes[edges[i].a].pos;
      const b = nodes[edges[i].b].pos;
      const offset = i * 6;
      edgePositions[offset] = a.x;
      edgePositions[offset + 1] = a.y;
      edgePositions[offset + 2] = a.z;
      edgePositions[offset + 3] = b.x;
      edgePositions[offset + 4] = b.y;
      edgePositions[offset + 5] = b.z;

      edgeColors[offset] = COLOR_EDGE_BASE.r;
      edgeColors[offset + 1] = COLOR_EDGE_BASE.g;
      edgeColors[offset + 2] = COLOR_EDGE_BASE.b;
      edgeColors[offset + 3] = COLOR_EDGE_BASE.r;
      edgeColors[offset + 4] = COLOR_EDGE_BASE.g;
      edgeColors[offset + 5] = COLOR_EDGE_BASE.b;
    }
    const edgeGeo = new THREE.BufferGeometry();
    edgeGeo.setAttribute('position', new THREE.BufferAttribute(edgePositions, 3));
    const edgeColorAttr = new THREE.BufferAttribute(edgeColors, 3);
    edgeColorAttr.setUsage(THREE.DynamicDrawUsage);
    edgeGeo.setAttribute('color', edgeColorAttr);

    const edgeMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.78,
    });
    const edgeLines = new THREE.LineSegments(edgeGeo, edgeMat);
    globeGroup.add(edgeLines);

    // Instanced encrypted packet dots gliding across P2P links
    const packetGeo = new THREE.BoxGeometry(0.044, 0.044, 0.044);
    const packetMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const packetMesh = new THREE.InstancedMesh(packetGeo, packetMat, MAX_PACKET_POOL);
    packetMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    packetMesh.count = 0;
    globeGroup.add(packetMesh);

    const activePackets = [];
    const scheduledWaves = [];

    const spawnPacket = (fromIdx, toIdx, isRelay, duration) => {
      if (activePackets.length >= MAX_PACKET_POOL) {
        activePackets.shift();
      }
      activePackets.push({
        from: nodes[fromIdx].pos,
        to: nodes[toIdx].pos,
        isRelay,
        t: 0,
        duration,
      });
    };

    const pickFrontMostNode = () => {
      const worldVec = new THREE.Vector3();
      let bestIdx = 0;
      let bestZ = -Infinity;
      for (let i = 0; i < nodes.length; i++) {
        worldVec.copy(nodes[i].pos).applyEuler(globeGroup.rotation);
        if (worldVec.z > bestZ) {
          bestZ = worldVec.z;
          bestIdx = i;
        }
      }
      return bestIdx;
    };

    const fireWave = (originIdx, silentCallback = false) => {
      const startNode = originIdx ?? pickFrontMostNode();
      const distances = computeHopWaves(nodes, startNode);
      const now = performance.now();

      nodes[startNode].pulse = 1.25;

      for (let i = 0; i < nodes.length; i++) {
        const hop = distances[i];
        if (!Number.isFinite(hop) || hop > 4) continue;

        if (hop > 0) {
          scheduledWaves.push({
            nodeIdx: i,
            triggerAt: now + hop * 115,
            strength: Math.max(0.45, 1.05 - hop * 0.16),
          });
        }

        if (hop < 3) {
          for (const { node: nb, edge } of nodes[i].neighbors) {
            if (distances[nb] !== hop + 1) continue;
            if (hop === 0) {
              edges[edge].pulse = 1.1;
              spawnPacket(i, nb, edges[edge].isRelay, 0.36);
            } else {
              scheduledWaves.push({
                edgeIdx: edge,
                fromIdx: i,
                toIdx: nb,
                triggerAt: now + hop * 125,
                strength: Math.max(0.55, 1.0 - hop * 0.18),
              });
            }
          }
        }
      }

      if (!silentCallback) {
        onPulseRef.current?.(startNode);
      }
    };

    triggerWaveRef.current = fireWave;
    rotateByRef.current = (dx, dy) => {
      globeGroup.rotation.y += dx;
      globeGroup.rotation.x = THREE.MathUtils.clamp(globeGroup.rotation.x + dy, -1.05, 1.05);
    };

    // Pointer / Orbit / Raycast interaction state
    const raycaster = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2(-99, -99);
    const dragState = {
      isDown: false,
      moved: false,
      startX: 0,
      startY: 0,
      lastX: 0,
      lastY: 0,
      velX: 0,
      velY: 0,
    };
    let hoveredIdx = null;
    let isVisible = true;

    const updatePointerNdc = (clientX, clientY) => {
      const rect = renderer.domElement.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    };

    const pickNodeAtPointer = () => {
      raycaster.setFromCamera(pointerNdc, camera);
      const hits = raycaster.intersectObject(hitMesh, false);
      if (hits.length > 0 && typeof hits[0].instanceId === 'number') {
        return hits[0].instanceId;
      }
      return null;
    };

    const onPointerDown = (e) => {
      dragState.isDown = true;
      dragState.moved = false;
      dragState.startX = e.clientX;
      dragState.startY = e.clientY;
      dragState.lastX = e.clientX;
      dragState.lastY = e.clientY;
      dragState.velX = 0;
      dragState.velY = 0;
      renderer.domElement.setPointerCapture?.(e.pointerId);
    };

    const onPointerMove = (e) => {
      updatePointerNdc(e.clientX, e.clientY);

      if (dragState.isDown) {
        const dx = e.clientX - dragState.lastX;
        const dy = e.clientY - dragState.lastY;
        if (Math.hypot(e.clientX - dragState.startX, e.clientY - dragState.startY) > 4) {
          dragState.moved = true;
        }
        if (dragState.moved) {
          globeGroup.rotation.y += dx * 0.0075;
          globeGroup.rotation.x = THREE.MathUtils.clamp(
            globeGroup.rotation.x + dy * 0.006,
            -1.05,
            1.05
          );
          dragState.velX = dx * 0.0075;
          dragState.velY = dy * 0.006;
        }
        dragState.lastX = e.clientX;
        dragState.lastY = e.clientY;
        return;
      }

      const nextHover = pickNodeAtPointer();
      if (nextHover !== hoveredIdx) {
        hoveredIdx = nextHover;
        if (nextHover === null) {
          setHoveredNode(null);
        } else {
          const n = nodes[nextHover];
          setHoveredNode({
            id: n.id + 1,
            isRelay: n.isRelay,
            rtt: n.rtt,
            peers: n.neighbors.length,
          });
        }
      }
    };

    const onPointerUp = (e) => {
      if (!dragState.isDown) return;
      dragState.isDown = false;
      renderer.domElement.releasePointerCapture?.(e.pointerId);

      if (!dragState.moved) {
        updatePointerNdc(e.clientX, e.clientY);
        const hitIdx = pickNodeAtPointer();
        fireWave(hitIdx ?? pickFrontMostNode(), false);
      }
    };

    const onPointerLeave = () => {
      dragState.isDown = false;
      pointerNdc.set(-99, -99);
      if (hoveredIdx !== null) {
        hoveredIdx = null;
        setHoveredNode(null);
      }
    };

    const domEl = renderer.domElement;
    domEl.addEventListener('pointerdown', onPointerDown);
    domEl.addEventListener('pointermove', onPointerMove);
    domEl.addEventListener('pointerup', onPointerUp);
    domEl.addEventListener('pointerleave', onPointerLeave);

    // ResizeObserver for crisp responsive sizing
    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.max(entry.contentRect.width, 200);
      const h = Math.max(entry.contentRect.height, 200);
      const aspect = w / h;
      camera.aspect = aspect;
      camera.position.z = aspect < 1 ? 5.15 / aspect : 5.15;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    resizeObserver.observe(container);

    // Pause render loop when scrolled out of viewport
    const intersectionObserver = new IntersectionObserver(
      ([entry]) => {
        isVisible = Boolean(entry?.isIntersecting);
      },
      { threshold: 0.02 }
    );
    intersectionObserver.observe(container);

    // Pre-allocated helpers for zero-GC animation loop
    const tmpColor = new THREE.Color();
    const tmpVec = new THREE.Vector3();
    let rafId = 0;
    let lastTime = performance.now();
    let lastAmbientAt = lastTime;

    const animateLoop = (now) => {
      rafId = requestAnimationFrame(animateLoop);
      if (!isVisible) {
        lastTime = now;
        return;
      }

      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;

      // Smooth orbit inertia + subtle idle spin
      if (!dragState.isDown) {
        if (Math.abs(dragState.velX) > 0.0001 || Math.abs(dragState.velY) > 0.0001) {
          globeGroup.rotation.y += dragState.velX;
          globeGroup.rotation.x = THREE.MathUtils.clamp(
            globeGroup.rotation.x + dragState.velY,
            -1.05,
            1.05
          );
          dragState.velX *= 0.92;
          dragState.velY *= 0.92;
        } else if (!prefersReducedMotion) {
          globeGroup.rotation.y += dt * (hoveredIdx !== null ? 0.04 : 0.14);
        }
      }

      // Subtle ambient peer packet every ~2.1s
      if (!prefersReducedMotion && now - lastAmbientAt > 2100) {
        lastAmbientAt = now;
        const src = Math.floor(Math.random() * nodes.length);
        const nbs = nodes[src].neighbors;
        if (nbs.length > 0) {
          const pick = nbs[Math.floor(Math.random() * nbs.length)];
          nodes[src].pulse = Math.max(nodes[src].pulse, 0.55);
          edges[pick.edge].pulse = Math.max(edges[pick.edge].pulse, 0.65);
          spawnPacket(src, pick.node, edges[pick.edge].isRelay, 0.55);
        }
      }

      // Process scheduled BFS wave arrivals
      for (let i = scheduledWaves.length - 1; i >= 0; i--) {
        const w = scheduledWaves[i];
        if (now >= w.triggerAt) {
          if (typeof w.nodeIdx === 'number') {
            nodes[w.nodeIdx].pulse = Math.max(nodes[w.nodeIdx].pulse, w.strength);
          }
          if (typeof w.edgeIdx === 'number') {
            edges[w.edgeIdx].pulse = Math.max(edges[w.edgeIdx].pulse, w.strength);
            spawnPacket(w.fromIdx, w.toIdx, edges[w.edgeIdx].isRelay, 0.42);
          }
          scheduledWaves.splice(i, 1);
        }
      }

      // Update nodes
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        n.pulse = Math.max(0, n.pulse - dt * 2.1);
        const isHovered = hoveredIdx === i;
        const targetScale = 1 + n.pulse * 0.95 + (isHovered ? 0.65 : 0);
        n.scale += (targetScale - n.scale) * Math.min(1, dt * 16);

        dummy.position.copy(n.pos);
        dummy.scale.setScalar(n.scale);
        dummy.lookAt(0, 0, 0);
        dummy.updateMatrix();
        nodeMesh.setMatrixAt(i, dummy.matrix);

        const baseCol = n.isRelay ? COLOR_NODE_RELAY_IDLE : COLOR_NODE_IDLE;
        const activeCol = n.isRelay ? COLOR_NODE_RELAY : COLOR_NODE_ACTIVE;
        const mix = Math.min(1, n.pulse + (isHovered ? 0.95 : 0));
        tmpColor.copy(baseCol).lerp(activeCol, mix);
        if (n.pulse > 0.85 && !n.isRelay) {
          tmpColor.lerp(COLOR_NODE_PEAK, (n.pulse - 0.85) * 2.2);
        }
        nodeMesh.setColorAt(i, tmpColor);
      }
      nodeMesh.instanceMatrix.needsUpdate = true;
      if (nodeMesh.instanceColor) nodeMesh.instanceColor.needsUpdate = true;

      // Update edges
      const hoverEdgeSet =
        hoveredIdx !== null ? new Set(nodes[hoveredIdx].edgeIndices) : null;

      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        e.pulse = Math.max(0, e.pulse - dt * 1.85);
        const isHoverEdge = hoverEdgeSet?.has(i) ?? false;

        tmpColor.copy(COLOR_EDGE_BASE);
        if (isHoverEdge) {
          tmpColor.lerp(e.isRelay ? COLOR_EDGE_RELAY : COLOR_EDGE_HOVER, 0.85);
        }
        if (e.pulse > 0) {
          tmpColor.lerp(
            e.isRelay ? COLOR_EDGE_RELAY : COLOR_EDGE_ACTIVE,
            Math.min(1, e.pulse)
          );
        }

        const offset = i * 6;
        edgeColors[offset] = tmpColor.r;
        edgeColors[offset + 1] = tmpColor.g;
        edgeColors[offset + 2] = tmpColor.b;
        edgeColors[offset + 3] = tmpColor.r;
        edgeColors[offset + 4] = tmpColor.g;
        edgeColors[offset + 5] = tmpColor.b;
      }
      edgeColorAttr.needsUpdate = true;

      // Update traveling packets
      let pCount = 0;
      for (let i = activePackets.length - 1; i >= 0; i--) {
        const pkt = activePackets[i];
        pkt.t += dt / pkt.duration;
        if (pkt.t >= 1) {
          activePackets.splice(i, 1);
          continue;
        }
        tmpVec.copy(pkt.from).lerp(pkt.to, pkt.t);
        const arcLift = 1 + Math.sin(pkt.t * Math.PI) * 0.035;
        tmpVec.multiplyScalar(arcLift);

        dummy.position.copy(tmpVec);
        const s = Math.sin(pkt.t * Math.PI) * 0.85 + 0.35;
        dummy.scale.setScalar(s);
        dummy.rotation.set(pkt.t * 4, pkt.t * 4, 0);
        dummy.updateMatrix();
        packetMesh.setMatrixAt(pCount, dummy.matrix);
        packetMesh.setColorAt(pCount, pkt.isRelay ? COLOR_NODE_RELAY : COLOR_NODE_PEAK);
        pCount++;
      }
      packetMesh.count = pCount;
      if (pCount > 0) {
        packetMesh.instanceMatrix.needsUpdate = true;
        if (packetMesh.instanceColor) packetMesh.instanceColor.needsUpdate = true;
      }

      renderer.render(scene, camera);
    };

    rafId = requestAnimationFrame(animateLoop);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      domEl.removeEventListener('pointerdown', onPointerDown);
      domEl.removeEventListener('pointermove', onPointerMove);
      domEl.removeEventListener('pointerup', onPointerUp);
      domEl.removeEventListener('pointerleave', onPointerLeave);

      coreGeo.dispose();
      coreMat.dispose();
      wireGeo.dispose();
      wireframe.dispose();
      wireMat.dispose();
      nodeGeo.dispose();
      nodeMat.dispose();
      hitGeo.dispose();
      hitMat.dispose();
      edgeGeo.dispose();
      edgeMat.dispose();
      packetGeo.dispose();
      packetMat.dispose();
      renderer.dispose();
      if (domEl.parentNode === container) {
        container.removeChild(domEl);
      }
    };
  }, []);

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      triggerWaveRef.current?.(null, false);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      rotateByRef.current?.(-0.22, 0);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      rotateByRef.current?.(0.22, 0);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      rotateByRef.current?.(0, -0.16);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      rotateByRef.current?.(0, 0.16);
    }
  };

  if (webglError) {
    return (
      <div className="mesh-3d-fallback mono">
        <span>WebGL P2P mesh · 44 encrypted peer nodes online</span>
      </div>
    );
  }

  return (
    <div
      className={`mesh-3d-stage ${hoveredNode ? 'is-node-hovered' : ''}`}
      role="button"
      tabIndex={0}
      data-draggable={hoveredNode ? undefined : 'true'}
      aria-label="Interactive 3D P2P peer mesh. Drag to orbit or click any node to emit an encrypted pulse."
      onKeyDown={handleKeyDown}
    >
      <div ref={mountRef} className="mesh-3d-canvas" />
      <div className="mesh-3d-hud mono" aria-hidden="true">
        {hoveredNode ? (
          <span className="mesh-3d-pill is-active">
            <span className={`mesh-3d-dot ${hoveredNode.isRelay ? 'is-relay' : ''}`} />
            PEER-{String(hoveredNode.id).padStart(2, '0')} ·{' '}
            {hoveredNode.isRelay ? 'WSS :443' : 'WebRTC'} · {hoveredNode.rtt} ms ·{' '}
            {hoveredNode.peers} links
          </span>
        ) : (
          <span className="mesh-3d-pill">Drag to orbit · Click node to pulse</span>
        )}
      </div>
    </div>
  );
}
