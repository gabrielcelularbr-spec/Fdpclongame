import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { initializeApp, getApps } from 'firebase/app';
import { getAuth, signInAnonymously, signInWithCustomToken, onAuthStateChanged } from 'firebase/auth';
import { getFirestore, doc, setDoc, updateDoc, onSnapshot, runTransaction } from 'firebase/firestore';
import { DEFAULT_BLACK_CARDS, DEFAULT_WHITE_CARDS } from './data/cards';

// Caminho fixo do banco usado por este projeto.
const appId = 'jogo-clon';

const firebaseConfig = {
  apiKey: "AIzaSyDfMzSGjSqaA6zh_CqXLp8WDbd6HGYwsnA",
  authDomain: "jogo-clon.firebaseapp.com",
  projectId: "jogo-clon",
  storageBucket: "jogo-clon.firebasestorage.app",
  messagingSenderId: "364976544594",
  appId: "1:364976544594:web:a2c5251bcec93b74f4b88b",
  measurementId: "G-VC1TJGQBYP"
};

let parsedConfig = firebaseConfig;
try {
  if (typeof __firebase_config !== 'undefined' && __firebase_config) {
    const cfg = JSON.parse(__firebase_config);
    if (cfg && cfg.apiKey) parsedConfig = cfg;
  }
} catch {
  parsedConfig = firebaseConfig;
}

const isFirebaseEnabled = Boolean(parsedConfig && parsedConfig.apiKey);
let firebaseApp = null;
let auth = null;
let db = null;

if (isFirebaseEnabled) {
  firebaseApp = getApps().length ? getApps()[0] : initializeApp(parsedConfig);
  auth = getAuth(firebaseApp);
  db = getFirestore(firebaseApp);
}

function countBlanks(text) {
  if (!text) return 1;
  const matches = text.match(/_{4,}/g);
  return matches ? matches.length : 1;
}

// embaralhamento uniforme (o sort com Math.random favorecia sempre as mesmas cartas)
function shuffle(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// cada aparelho guarda o que já saiu (da mais antiga para a mais recente), mesmo entre salas
function readHistory(key) {
  try {
    const list = JSON.parse(localStorage.getItem(key));
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}
function remember(key, texts) {
  if (!texts.length) return;
  try {
    const list = readHistory(key).filter((t) => !texts.includes(t));
    localStorage.setItem(key, JSON.stringify([...list, ...texts].slice(-600)));
  } catch { /* navegador sem armazenamento */ }
}
// pop() tira do fim: primeiro as inéditas, depois as que saíram há mais tempo
function buildDeck(cards, key) {
  const history = readHistory(key);
  const seen = history.filter((t) => cards.includes(t)).reverse();
  return [...seen, ...shuffle(cards.filter((t) => !history.includes(t)))];
}
const WHITE_HISTORY = 'sdp-brancas';
const BLACK_HISTORY = 'sdp-pretas';

const MAX_PLAYERS = 8; // 40 cartas brancas / 5 por mão

// inUse = textos que já estão na mão de alguém ou na mesa
function drawWhiteCards(deck, count, allCards, inUse) {
  let pool = [...deck];
  const drawn = [];
  for (let i = 0; i < count; i++) {
    if (pool.length === 0) pool = buildDeck(allCards.filter((t) => !inUse.has(t)), WHITE_HISTORY);
    if (pool.length === 0) break;
    const text = pool.pop();
    inUse.add(text);
    drawn.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${i}`, text });
  }
  return { drawn, remainingDeck: pool };
}

// ordem das respostas muda a cada rodada, para o juiz não descobrir o autor
function hashText(text) {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

const SAVED_ROOM_KEY = 'sdp-sala';
function saveRoomCode(code) {
  try {
    if (code) localStorage.setItem(SAVED_ROOM_KEY, code);
    else localStorage.removeItem(SAVED_ROOM_KEY);
  } catch { /* navegador sem armazenamento */ }
}
function readRoomCode() {
  try { return localStorage.getItem(SAVED_ROOM_KEY) || ''; } catch { return ''; }
}

// devolve a sala sem o jogador, ajustando dono, juiz e andamento da rodada
function removePlayer(room, uid) {
  let players = room.players.filter((p) => p.uid !== uid);
  const humans = players.filter((p) => !p.isBot);
  const submissions = { ...(room.submissions || {}) };
  delete submissions[uid];
  let { hostId, judgeId, status } = room;
  if (hostId === uid && humans.length) hostId = humans[0].uid;
  if (status !== 'lobby' && (players.length < 3 || !humans.length)) {
    return { players, hostId, judgeId: hostId, status: 'lobby', round: 0, submissions: {}, currentBlackCard: '', revealIndex: 0, winnerInfo: null };
  }
  if (judgeId === uid && humans.length) {
    const oldIndex = room.players.findIndex((p) => p.uid === uid);
    const after = [...room.players.slice(oldIndex + 1), ...room.players.slice(0, oldIndex)];
    judgeId = after.find((p) => !p.isBot).uid;
    // o novo juiz recebe de volta as cartas que já tinha enviado
    if ((status === 'choosing' || status === 'judging') && submissions[judgeId]) {
      const back = submissions[judgeId].map((text, i) => ({ id: `volta-${Date.now()}-${i}`, text }));
      players = players.map((p) => p.uid === judgeId ? { ...p, hand: [...p.hand, ...back] } : p);
      delete submissions[judgeId];
    }
  }
  if (status === 'choosing' || status === 'judging') {
    status = players.every((p) => p.uid === judgeId || submissions[p.uid]) ? 'judging' : 'choosing';
  }
  return { players, hostId, judgeId, status, submissions, revealIndex: 0 };
}

const BOT_NAMES = ['Bot Caótico', 'Bot Tóxico', 'Bot Sem Noção', 'Bot do RH'];

export default function App() {
  const [user, setUser] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState('');
  const [nickname, setNickname] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [roomCode, setRoomCode] = useState('');
  const [room, setRoom] = useState(null);
  const [selectedCardIds, setSelectedCardIds] = useState([]);
  const [selectedSubmissionUid, setSelectedSubmissionUid] = useState(null);
  const [toast, setToast] = useState(null);

  const showToast = useCallback((message, type = 'info') => {
    setToast({ message, type });
    setTimeout(() => setToast((prev) => (prev?.message === message ? null : prev)), type === 'error' ? 7000 : 2600);
  }, []);

  useEffect(() => {
    if (!isFirebaseEnabled || !auth) {
      setAuthError('A configuração do Firebase não foi encontrada.');
      setAuthReady(true);
      return;
    }
    let signingIn = false;
    const unsub = onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        setUser(firebaseUser);
        setAuthError('');
        setAuthReady(true);
        return;
      }
      if (signingIn) return;
      signingIn = true;
      try {
        if (typeof __initial_auth_token !== 'undefined' && __initial_auth_token) {
          await signInWithCustomToken(auth, __initial_auth_token);
        } else {
          await signInAnonymously(auth);
        }
      } catch (error) {
        setUser(null);
        setAuthError(`Não foi possível autenticar no Firebase: ${error?.message || 'erro desconhecido'}`);
        setAuthReady(true);
      }
    }, (error) => {
      setUser(null);
      setAuthError(`Falha na autenticação: ${error?.message || 'erro desconhecido'}`);
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!isFirebaseEnabled || !user || !roomCode) return;
    const ref = doc(db, 'artifacts', appId, 'public', 'data', 'rooms', roomCode);
    const unsub = onSnapshot(ref, (snap) => {
      const data = snap.exists() ? snap.data() : null;
      if (data?.players?.some((p) => p.uid === user.uid)) {
        setRoom(data);
        return;
      }
      saveRoomCode('');
      setRoom(null);
      setRoomCode('');
      showToast('Você não está mais nessa sala.', 'error');
    }, (error) => {
      showToast(`Erro ao atualizar a sala: ${error?.message || 'verifique as permissões do Firestore'}`, 'error');
    });
    return () => unsub();
  }, [user, roomCode, showToast]);

  useEffect(() => {
    if (!user) return;
    const saved = readRoomCode();
    if (saved) setRoomCode(saved);
  }, [user]);

  const recorded = useRef(new Set());
  useEffect(() => {
    if (!room || room.status === 'lobby') return;
    const fresh = (id) => !recorded.current.has(id) && Boolean(recorded.current.add(id));
    const white = room.players.flatMap((p) => p.hand || []).filter((c) => fresh(c.id)).map((c) => c.text);
    room.players.filter((p) => p.isBot).forEach((p) => {
      (room.submissions?.[p.uid] || []).forEach((t) => { if (fresh(`${room.code}-${room.round}-${t}`)) white.push(t); });
    });
    remember(WHITE_HISTORY, white);
    if (room.currentBlackCard && fresh(`${room.code}-${room.round}-p-${room.currentBlackCard}`)) remember(BLACK_HISTORY, [room.currentBlackCard]);
  }, [room]);

  const updateRoomData = useCallback(async (code, partial) => {
    if (!isFirebaseEnabled || !db) {
      showToast('Firebase não está configurado neste projeto.', 'error');
      return false;
    }
    if (!user) {
      showToast(authError || 'Aguarde a conexão com o Firebase e tente novamente.', 'error');
      return false;
    }
    try {
      const ref = doc(db, 'artifacts', appId, 'public', 'data', 'rooms', code);
      // sala nova: cria; sala existente: substitui os campos (merge mantinha respostas antigas)
      if (partial.hostId) await setDoc(ref, partial);
      else await updateDoc(ref, partial);
      setRoom((current) => current && current.code === code ? { ...current, ...partial } : { ...partial });
      return true;
    } catch (error) {
      const detail = error?.code ? `${error.code}: ` : '';
      showToast(`Não foi possível salvar no servidor. ${detail}${error?.message || 'Confira as regras do Firestore.'}`, 'error');
      return false;
    }
  }, [user, authError, showToast]);

  const me = useMemo(() => room?.players?.find((p) => p.uid === user?.uid) || null, [room, user]);
  const isHost = Boolean(room && user && room.hostId === user.uid);
  const isJudge = Boolean(room && user && room.judgeId === user.uid);
  const blanksCount = useMemo(() => countBlanks(room?.currentBlackCard), [room?.currentBlackCard]);
  const hasSubmitted = Boolean(room && user && room.submissions?.[user.uid]);

  const shuffledSubmissions = useMemo(() => {
    if (!room?.submissions) return [];
    return Object.entries(room.submissions)
      .map(([uid, cards]) => ({ uid, cards }))
      .sort((a, b) => hashText(`${a.uid}-${room.round}`) - hashText(`${b.uid}-${room.round}`));
  }, [room?.submissions, room?.round]);

  const handleCreateRoom = async () => {
    if (!user) return showToast(authError || 'Sem conexão com o Firebase. Não é possível criar sala.', 'error');
    if (!nickname.trim()) return showToast('Digite seu apelido!', 'error');
    const code = Math.random().toString(36).substring(2, 6).toUpperCase();
    const newRoom = {
      code,
      hostId: user.uid,
      status: 'lobby',
      round: 0,
      targetScore: 5,
      handSize: 5,
      judgeId: user.uid,
      currentBlackCard: '',
      players: [{ uid: user.uid, name: nickname.trim(), score: 0, hand: [], isBot: false }],
      submissions: {},
      revealIndex: 0,
      winnerInfo: null,
    };
    const saved = await updateRoomData(code, newRoom);
    if (!saved) return;
    saveRoomCode(code);
    setRoomCode(code);
    setRoom(newRoom);
    showToast(`Sala ${code} criada!`, 'success');
  };

  const handleJoinRoom = async () => {
    if (!user) return showToast(authError || 'Sem conexão com o Firebase. Não é possível entrar.', 'error');
    if (!nickname.trim()) return showToast('Digite seu apelido!', 'error');
    const code = joinCode.trim().toUpperCase();
    if (code.length < 4) return showToast('Código inválido.', 'error');
    try {
      const ref = doc(db, 'artifacts', appId, 'public', 'data', 'rooms', code);
      let joinedRoom = null;
      await runTransaction(db, async (transaction) => {
        const snap = await transaction.get(ref);
        if (!snap.exists()) throw new Error('Sala não encontrada. Confira o código.');
        const existing = snap.data();
        const currentPlayers = Array.isArray(existing.players) ? existing.players : [];
        const alreadyInRoom = currentPlayers.some((player) => player.uid === user.uid);
        const players = alreadyInRoom ? currentPlayers : [
          ...currentPlayers,
          { uid: user.uid, name: nickname.trim(), score: 0, hand: [], isBot: false }
        ];
        if (!alreadyInRoom && existing.status !== 'lobby') throw new Error('A partida já começou.');
        if (!alreadyInRoom && currentPlayers.length >= MAX_PLAYERS) throw new Error('A sala está cheia.');
        if (!alreadyInRoom) transaction.update(ref, { players });
        joinedRoom = { ...existing, players };
      });
      saveRoomCode(code);
      setRoom(joinedRoom);
      setRoomCode(code);
      showToast(`Entrou na sala ${code}!`, 'success');
    } catch (error) {
      showToast(error?.message || 'Não foi possível entrar. Verifique o código e as permissões do Firestore.', 'error');
    }
  };

  const handleAddBot = async () => {
    if (!room) return;
    if (room.players.length >= MAX_PLAYERS) return showToast('A sala está cheia.', 'error');
    const idx = room.players.filter((p) => p.isBot).length;
    const bot = { uid: `bot-${Date.now()}-${idx}`, name: BOT_NAMES[idx % BOT_NAMES.length], score: 0, hand: [], isBot: true };
    await updateRoomData(room.code, { players: [...room.players, bot] });
  };

  const removeFromRoom = async (code, uid) => {
    try {
      const ref = doc(db, 'artifacts', appId, 'public', 'data', 'rooms', code);
      await runTransaction(db, async (transaction) => {
        const snap = await transaction.get(ref);
        const current = snap.data();
        if (!current?.players?.some((p) => p.uid === uid)) return;
        transaction.update(ref, removePlayer(current, uid));
      });
    } catch (error) {
      showToast(`Não foi possível remover: ${error?.message || 'tente novamente'}`, 'error');
    }
  };

  const handleLeave = async () => {
    const code = room.code;
    saveRoomCode('');
    setRoom(null);
    setRoomCode('');
    setSelectedCardIds([]);
    await removeFromRoom(code, user.uid);
  };

  const handleKick = async (player) => {
    if (!window.confirm(`Remover ${player.name} da sala?`)) return;
    await removeFromRoom(room.code, player.uid);
  };

  const handleStartGame = async () => {
    if (!room || room.players.length < 3) return showToast('Mínimo 3 jogadores (ou bots).', 'error');
    // o baralho continua entre partidas: carta que já saiu não volta até acabar
    let deckBlack = room.deckBlack?.length ? [...room.deckBlack] : buildDeck(DEFAULT_BLACK_CARDS, BLACK_HISTORY);
    let deckWhite = room.deckWhite ? [...room.deckWhite] : buildDeck(DEFAULT_WHITE_CARDS, WHITE_HISTORY);
    const currentBlackCard = deckBlack.pop();
    const blanks = countBlanks(currentBlackCard);
    const judgeId = room.players[0].uid;
    const submissions = {};
    const inUse = new Set();
    const players = room.players.map((p) => {
      const { drawn, remainingDeck } = drawWhiteCards(deckWhite, 5, DEFAULT_WHITE_CARDS, inUse);
      deckWhite = remainingDeck;
      if (p.isBot && p.uid !== judgeId) {
        submissions[p.uid] = drawn.slice(0, blanks).map((c) => c.text);
        return { ...p, score: 0, hand: drawn.slice(blanks) };
      }
      return { ...p, score: 0, hand: drawn };
    });
    const status = Object.keys(submissions).length >= players.filter((p) => p.uid !== judgeId).length ? 'judging' : 'choosing';
    setSelectedCardIds([]);
    setSelectedSubmissionUid(null);
    await updateRoomData(room.code, { status, round: 1, judgeId, currentBlackCard, players, submissions, revealIndex: 0, winnerInfo: null, deckBlack, deckWhite });
  };

  const handleToggleCard = (id) => {
    if (isJudge || hasSubmitted) return;
    setSelectedCardIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= blanksCount ? [...prev.slice(1), id] : [...prev, id]);
  };

  const handleSubmitCards = async () => {
    if (!room || !me || selectedCardIds.length !== blanksCount) return;
    const picked = [...selectedCardIds];
    try {
      const ref = doc(db, 'artifacts', appId, 'public', 'data', 'rooms', room.code);
      await runTransaction(db, async (transaction) => {
        const snap = await transaction.get(ref);
        const current = snap.data();
        if (!current || current.status !== 'choosing' || current.submissions?.[user.uid]) return;
        const hand = current.players.find((p) => p.uid === user.uid)?.hand || [];
        const chosen = picked.map((id) => hand.find((c) => c.id === id)?.text).filter(Boolean);
        if (chosen.length !== picked.length) return;
        const submissions = { ...(current.submissions || {}), [user.uid]: chosen };
        const players = current.players.map((p) => p.uid === user.uid ? { ...p, hand: p.hand.filter((c) => !picked.includes(c.id)) } : p);
        const status = Object.keys(submissions).length >= players.filter((p) => p.uid !== current.judgeId).length ? 'judging' : 'choosing';
        transaction.update(ref, { players, submissions, status, revealIndex: 0 });
      });
      setSelectedCardIds([]);
    } catch (error) {
      showToast(`Não foi possível enviar: ${error?.message || 'tente novamente'}`, 'error');
    }
  };

  const handleNextRound = async () => {
    if (!room) return;
    let deckBlack = [...(room.deckBlack || [])];
    let deckWhite = [...(room.deckWhite || [])];
    if (!deckBlack.length) deckBlack = buildDeck(DEFAULT_BLACK_CARDS, BLACK_HISTORY);
    const currentBlackCard = deckBlack.pop();
    const blanks = countBlanks(currentBlackCard);
    // só pessoas podem ser juiz (bot como juiz travava a partida)
    const humans = room.players.filter((p) => !p.isBot);
    const nextJudgeId = humans[(humans.findIndex((p) => p.uid === room.judgeId) + 1) % humans.length].uid;
    const inUse = new Set(room.players.flatMap((p) => (p.hand || []).map((c) => c.text)));
    const submissions = {};
    const players = room.players.map((p) => {
      let hand = [...(p.hand || [])];
      if (p.uid !== nextJudgeId && hand.length < 5) {
        const { drawn, remainingDeck } = drawWhiteCards(deckWhite, 5 - hand.length, DEFAULT_WHITE_CARDS, inUse);
        hand = [...hand, ...drawn];
        deckWhite = remainingDeck;
      }
      if (p.isBot && p.uid !== nextJudgeId) {
        submissions[p.uid] = hand.slice(0, blanks).map((c) => c.text);
        hand = hand.slice(blanks);
      }
      return { ...p, hand };
    });
    const status = Object.keys(submissions).length >= players.filter((p) => p.uid !== nextJudgeId).length ? 'judging' : 'choosing';
    setSelectedCardIds([]);
    setSelectedSubmissionUid(null);
    await updateRoomData(room.code, { status, round: (room.round || 1) + 1, judgeId: nextJudgeId, currentBlackCard, players, submissions, revealIndex: 0, winnerInfo: null, deckBlack, deckWhite });
  };

  if (!authReady) return <div className="min-h-screen bg-neutral-950 text-white flex items-center justify-center">Carregando...</div>;

  return (
    <div className="min-h-screen bg-neutral-950 text-white p-4 max-w-md mx-auto flex flex-col gap-4">
      {toast && <div className={`fixed top-4 left-1/2 -translate-x-1/2 z-50 ${toast.type === 'error' ? 'bg-red-600 text-white' : 'bg-yellow-400 text-black'} text-xs font-black px-4 py-2 rounded-full`}>{toast.message}</div>}

      {!room ? (
        <div className="m-auto w-full bg-neutral-900 border border-neutral-800 rounded-3xl p-5 space-y-4">
          <div className="text-center">
            <h1 className="text-4xl font-black">S.D.P.</h1>
            <p className="text-xs text-neutral-400">{user ? '🟢 Conectado' : '🔴 Sem conexão'}</p>
            {authError && <p className="text-xs text-red-300 break-words">{authError}</p>}
          </div>
          <input value={nickname} onChange={(e) => setNickname(e.target.value)} placeholder="Seu apelido" className="w-full bg-neutral-950 border border-neutral-700 rounded-xl px-4 py-3 text-sm font-bold" />
          <button onClick={handleCreateRoom} disabled={!user} className="w-full disabled:opacity-40 bg-yellow-400 text-black font-black py-3.5 rounded-xl text-sm">Criar Nova Sala</button>
          <div className="flex gap-2">
            <input value={joinCode} onChange={(e) => setJoinCode(e.target.value.toUpperCase())} placeholder="CÓDIGO" maxLength={4} className="w-28 text-center bg-neutral-950 border border-neutral-700 rounded-xl px-3 py-3 text-sm font-black" />
            <button onClick={handleJoinRoom} disabled={!user} className="flex-1 disabled:opacity-40 bg-neutral-800 text-white font-black py-3 rounded-xl text-sm">Entrar</button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between bg-neutral-900 border border-neutral-800 rounded-2xl px-4 py-2.5">
            <span className="font-black text-yellow-400">Sala {room.code}</span>
            <span className="text-xs font-bold">Rodada {room.round || '-'}</span>
            <button onClick={handleLeave} className="text-xs text-neutral-400">Sair</button>
          </div>

          {room.status === 'lobby' && (
            <div className="space-y-3">
              <div className="flex justify-between items-center">
                <h2 className="text-sm font-black">Jogadores ({room.players.length})</h2>
                {isHost && <button onClick={handleAddBot} className="text-xs bg-neutral-800 text-yellow-400 px-3 py-1 rounded-full font-black">+ Bot</button>}
              </div>
              {room.players.map((p) => (
                <div key={p.uid} className="bg-neutral-900 rounded-xl px-4 py-2.5 text-sm font-bold flex justify-between">
                  <span>{p.name}</span>
                  <span className="flex gap-3">
                    {p.uid === room.hostId && <span className="text-yellow-400 text-xs">HOST</span>}
                    {isHost && p.uid !== user.uid && <button onClick={() => handleKick(p)} className="text-xs text-red-400">Remover</button>}
                  </span>
                </div>
              ))}
              {isHost && <button onClick={handleStartGame} className="w-full bg-yellow-400 text-black font-black py-4 rounded-2xl">Iniciar Partida</button>}
            </div>
          )}

          {room.status !== 'lobby' && (
            <>
              <div className="bg-black border-2 border-neutral-700 rounded-3xl p-5 space-y-2">
                <p className="text-[10px] font-black uppercase text-yellow-400">{isJudge ? 'Você é o Juiz' : `Escolha ${blanksCount}`}</p>
                <p className="text-lg font-black">{room.currentBlackCard}</p>
              </div>

              {room.status === 'choosing' && !isJudge && !hasSubmitted && (
                <div className="space-y-3">
                  <div className="flex gap-3 overflow-x-auto pb-2">
                    {(me?.hand || []).map((card) => (
                      <button key={card.id} onClick={() => handleToggleCard(card.id)} className={`shrink-0 w-40 min-h-[160px] bg-white text-black rounded-2xl p-3 text-left font-black text-sm border-4 ${selectedCardIds.includes(card.id) ? 'border-yellow-400' : 'border-neutral-200'}`}>
                        {card.text}
                      </button>
                    ))}
                  </div>
                  <button onClick={handleSubmitCards} disabled={selectedCardIds.length !== blanksCount} className="w-full bg-yellow-400 disabled:bg-neutral-800 text-black font-black py-3.5 rounded-2xl">
                    Enviar ({selectedCardIds.length}/{blanksCount})
                  </button>
                </div>
              )}

              {room.status === 'choosing' && (isJudge || hasSubmitted) && (
                <p className="text-center text-sm text-neutral-400 font-bold">Aguardando os outros jogadores...</p>
              )}

              {room.status === 'judging' && shuffledSubmissions[room.revealIndex || 0] && (
                <div className="space-y-3">
                  <div className="bg-white text-black rounded-3xl p-6 font-black text-xl">
                    {shuffledSubmissions[room.revealIndex || 0].cards.join(' / ')}
                  </div>
                  {isJudge && (
                    <div className="grid grid-cols-2 gap-2">
                      <button onClick={() => updateRoomData(room.code, { revealIndex: Math.max(0, (room.revealIndex || 0) - 1) })} className="bg-neutral-800 py-3 rounded-xl font-black">← Anterior</button>
                      <button onClick={() => updateRoomData(room.code, { revealIndex: Math.min(shuffledSubmissions.length - 1, (room.revealIndex || 0) + 1) })} className="bg-neutral-800 py-3 rounded-xl font-black">Próxima →</button>
                      <button onClick={async () => {
                        const sub = shuffledSubmissions[room.revealIndex || 0];
                        setSelectedSubmissionUid(sub.uid);
                        const winner = room.players.find((p) => p.uid === sub.uid);
                        const players = room.players.map((p) => p.uid === sub.uid ? { ...p, score: (p.score || 0) + 1 } : p);
                        const over = ((winner?.score || 0) + 1) >= (room.targetScore || 5);
                        await updateRoomData(room.code, { players, status: over ? 'game_over' : 'round_end', winnerInfo: { uid: winner.uid, name: winner.name, cards: sub.cards } });
                      }} className="col-span-2 bg-yellow-400 text-black py-3.5 rounded-xl font-black">Eleger esta carta</button>
                    </div>
                  )}
                </div>
              )}

              {(room.status === 'round_end' || room.status === 'game_over') && (
                <div className="bg-neutral-900 border border-yellow-400 rounded-3xl p-5 text-center space-y-3">
                  <p className="text-xs font-black text-yellow-400">{room.status === 'game_over' ? 'Campeão!' : 'Ponto da Rodada'}</p>
                  <p className="text-2xl font-black">{room.winnerInfo?.name}</p>
                  {isHost && (
                    <button onClick={room.status === 'game_over' ? handleStartGame : handleNextRound} className="w-full bg-yellow-400 text-black font-black py-3.5 rounded-2xl">
                      {room.status === 'game_over' ? 'Jogar Novamente' : 'Próxima Rodada →'}
                    </button>
                  )}
                </div>
              )}

              <div className="bg-neutral-900 border border-neutral-800 rounded-3xl p-4 space-y-2">
                <h2 className="text-xs font-black uppercase text-yellow-400">Placar (até {room.targetScore || 5})</h2>
                {[...room.players].sort((a, b) => (b.score || 0) - (a.score || 0)).map((p) => (
                  <div key={p.uid} className="flex items-center justify-between gap-2 text-sm font-bold">
                    <span className="truncate">{p.name}{p.uid === user?.uid ? ' (você)' : ''}</span>
                    <span className="flex items-center gap-3 shrink-0">
                      {p.uid === room.judgeId && <span className="text-xs text-yellow-400">Juiz</span>}
                      {room.status === 'choosing' && p.uid !== room.judgeId && <span className="text-xs text-neutral-400">{room.submissions?.[p.uid] ? 'Enviou' : 'Escolhendo'}</span>}
                      {isHost && p.uid !== user.uid && <button onClick={() => handleKick(p)} className="text-xs text-red-400">Remover</button>}
                      <span className="w-6 text-right text-yellow-400">{p.score || 0}</span>
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
