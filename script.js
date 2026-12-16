// ============================================================
// AQUACONTROL — banco na VPS do ParHub (pedido #600, 19/11/2026)
// Esta parte roda antes do resto do script.js (que é o mesmo de antes; só o endereço do banco mudou). Ela:
//  1. troca o endereço do banco: Supabase → VPS (o mesmo banco que a tela Academia do ParHub usa);
//  2. faz o papel do "tempo real" do Supabase: confere as mudanças a cada 4 s e a tela se atualiza sozinha
//     (aluno, turma, experimental, reposição, histórico — feitos aqui, no ParHub ou pela IA do WhatsApp);
//  3. ao salvar turmas, modalidades ou professores, junta com o que outro computador / o ParHub mudou no meio tempo;
//  4. só abre depois que o banco da VPS foi copiado e ligado (antes disso mostra "em atualização").
// ============================================================
(function () {
    'use strict';
    var VPS_URL = 'https://api.iaparhub.com.br/aquacontrol';
    var VERSAO = '600.20261119';
    var A_CADA_VISIVEL = 4000, A_CADA_ESCONDIDO = 30000, CONFERE_ATIVO = 60000;

    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
        console.error('AquaControl #600: a biblioteca do banco não carregou.');
        return;
    }

    // Dados guardados no navegador vinham do Supabase: a primeira leitura passa a ser sempre do banco.
    try {
        ['cache_alunos', 'cache_turmas', 'cache_experimentais', 'cache_historico', 'cache_modalidades', 'cache_professores', 'cache_reposicoes']
            .forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) { /* navegador sem localStorage */ }

    var cliente = null;
    var ultimo = null;          // última mudança já vista
    var assinaturas = [];       // { tabela, evento, fn(payload) } — as do script.js / aquacontrol-452.js
    var proprias = [];          // { tabela, fn(linhas) } — as deste arquivo
    var timer = null, rodando = false, iniciado = false, bloqueado = false, ultimoConfereAtivo = 0;

    var criarOriginal = window.supabase.createClient;
    window.supabase.createClient = function (url, chave, opcoes) {
        cliente = criarOriginal.call(window.supabase, VPS_URL, chave, opcoes);
        cliente.channel = criarCanal;
        buscarUltimo();
        window.aquaVps = { versao: VERSAO, url: VPS_URL, conferirAgora: function () { agendar(0); } };
        return cliente;
    };

    // ---------- 2. "Tempo real" por conferência ----------
    function criarCanal() {
        var canal = {
            on: function (tipo, filtro, fn) {
                if (tipo === 'postgres_changes' && filtro && filtro.table && typeof fn === 'function') {
                    assinaturas.push({ tabela: filtro.table, evento: String(filtro.event || '*').toUpperCase(), fn: fn });
                }
                return canal;
            },
            subscribe: function (cb) {
                iniciar();
                if (typeof cb === 'function') setTimeout(function () { cb('SUBSCRIBED'); }, 0);
                return canal;
            },
            unsubscribe: function () { return Promise.resolve('ok'); }
        };
        return canal;
    }

    async function buscarUltimo() {
        try {
            var r = await cliente.from('espelho_mudancas').select('id').order('id', { ascending: false }).limit(1);
            if (!r.error) ultimo = (r.data && r.data.length) ? r.data[0].id : 0;
        } catch (e) { /* tenta de novo na conferência */ }
    }

    function iniciar() {
        if (iniciado) return;
        iniciado = true;
        document.addEventListener('visibilitychange', function () { if (!document.hidden) agendar(0); });
        window.addEventListener('focus', function () { agendar(0); });
        agendar(0);
    }

    function agendar(ms) {
        if (bloqueado) return;
        clearTimeout(timer);
        timer = setTimeout(conferir, ms);
    }

    async function conferir() {
        if (rodando || bloqueado) return;
        rodando = true;
        try {
            if (ultimo === null) {
                await buscarUltimo();
            } else {
                var r = await cliente.from('espelho_mudancas').select('id,tabela,evento,registro')
                    .gt('id', ultimo).order('id', { ascending: true }).limit(500);
                if (r.error) throw r.error;
                if (r.data && r.data.length) {
                    ultimo = r.data[r.data.length - 1].id;
                    await despachar(r.data);
                }
            }
            if (Date.now() - ultimoConfereAtivo > CONFERE_ATIVO) {
                ultimoConfereAtivo = Date.now();
                if ((await situacaoBanco()) === 'nao') { bloquear(); return; }
            }
        } catch (e) {
            console.warn('AquaControl #600: conferência de mudanças falhou, tento de novo.', e && e.message ? e.message : e);
        } finally {
            rodando = false;
            agendar(document.hidden ? A_CADA_ESCONDIDO : A_CADA_VISIVEL);
        }
    }

    async function despachar(linhas) {
        var porTabela = {};
        linhas.forEach(function (l) { (porTabela[l.tabela] = porTabela[l.tabela] || []).push(l); });
        for (var tabela in porTabela) {
            var lista = porTabela[tabela];
            var eventos = {};
            lista.forEach(function (l) { eventos[l.evento] = true; });
            var ultimoEv = lista[lista.length - 1];
            var payload = { schema: 'public', table: tabela, eventType: ultimoEv.evento, commit_timestamp: new Date().toISOString(),
                            new: { id: ultimoEv.registro }, old: { id: ultimoEv.registro } };
            for (var i = 0; i < assinaturas.length; i++) {
                var a = assinaturas[i];
                if (a.tabela !== tabela || (a.evento !== '*' && !eventos[a.evento])) continue;
                try { await a.fn(payload); } catch (e) { console.warn('AquaControl #600: atualização da tela falhou', e); }
            }
            for (var j = 0; j < proprias.length; j++) {
                if (proprias[j].tabela !== tabela) continue;
                try { await proprias[j].fn(lista); } catch (e) { console.warn('AquaControl #600: atualização da tela falhou', e); }
            }
        }
    }

    function existe(nome) { return typeof window[nome] === 'function'; }
    function redesenhar() {
        if (existe('renderizarTudo')) renderizarTudo();
        if (existe('renderPainelExperimentaisHoje')) renderPainelExperimentaisHoje();
        if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
    }

    // O que o script.js não escutava: turmas/modalidades/professores, histórico e experimental apagada (resultado dado no ParHub).
    proprias.push({ tabela: 'config', fn: async function (lista) {
        var chaves = {};
        lista.forEach(function (l) { chaves[l.registro] = true; });
        if (chaves.turmas && existe('carregarTurmas')) { await carregarTurmas(true); base.turmas = copia(horariosConfig); }
        if (chaves.modalidades && existe('carregarModalidades')) { await carregarModalidades(true); base.modalidades = copia(modalidadesDisponiveis); }
        if (chaves.professores && existe('carregarProfessores')) { await carregarProfessores(true); base.professores = copia(professoresDisponiveis); }
        redesenhar();
    } });
    proprias.push({ tabela: 'historico_experimentais', fn: async function () {
        if (existe('carregarHistoricoExperimental')) await carregarHistoricoExperimental(true);
        if (existe('carregarFaltas452')) await carregarFaltas452();
        redesenhar();
    } });
    proprias.push({ tabela: 'experimentais_futuros', fn: async function (lista) {
        if (!lista.some(function (l) { return l.evento === 'DELETE'; })) return; // INSERT/UPDATE o script.js já trata
        if (existe('carregarExperimentais')) await carregarExperimentais(true);
        redesenhar();
    } });

    // ---------- 4. Só abre com o banco da VPS ligado ----------
    async function situacaoBanco() {
        try {
            var r = await cliente.from('espelho_estado').select('valor').eq('chave', 'ativo');
            if (r.error) return 'erro';
            return (r.data && r.data.length) ? r.data[0].valor : 'nao';
        } catch (e) { return 'erro'; }
    }

    function aviso(titulo, texto) {
        var id = 'aviso600';
        if (document.getElementById(id)) return;
        var d = document.createElement('div');
        d.id = id;
        d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(7,26,61,.55);display:flex;align-items:center;justify-content:center;padding:16px;font-family:Inter,system-ui,sans-serif';
        d.innerHTML = '<div style="background:#fff;color:#071a3d;max-width:420px;width:100%;border-radius:12px;padding:28px 24px;text-align:center;box-shadow:0 8px 30px rgba(0,0,0,.2)">' +
            '<h2 style="font-size:18px;margin:0 0 10px">' + titulo + '</h2><p style="font-size:14px;line-height:1.5;color:#5b6785;margin:0 0 18px">' + texto + '</p>' +
            '<button onclick="location.reload()" style="background:#0a5cff;color:#fff;border:0;border-radius:8px;padding:10px 20px;font-weight:600;cursor:pointer">Tentar de novo</button></div>';
        document.body.appendChild(d);
    }

    function bloquear() {
        bloqueado = true;
        clearTimeout(timer);
        aviso('AquaControl em atualização', 'O sistema está sendo atualizado. Use a tela Academia do ParHub (app.iaparhub.com.br) ou tente de novo em alguns minutos.');
    }

    // ---------- 3. Juntar listas salvas ao mesmo tempo em dois lugares ----------
    var base = { turmas: null, modalidades: null, professores: null };
    function copia(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
    function chaveDe(item) { return (item && typeof item === 'object') ? String(item.id) : JSON.stringify(item); }

    // base = como estava quando este computador leu; local = como ficou aqui; remoto = como está no banco agora.
    function juntar(baseL, local, remoto) {
        var mapa = function (l) { var m = {}; (l || []).forEach(function (x) { m[chaveDe(x)] = x; }); return m; };
        var b = mapa(baseL), l = mapa(local), r = mapa(remoto);
        var saida = (remoto || []).filter(function (x) {
            var k = chaveDe(x);
            return !(k in b && !(k in l)); // apagado aqui
        }).map(function (x) {
            var k = chaveDe(x);
            if (k in b && k in l && JSON.stringify(l[k]) !== JSON.stringify(b[k])) return l[k]; // mudado aqui
            return x;
        });
        (local || []).forEach(function (x) {
            var k = chaveDe(x);
            if (!(k in b) && !(k in r)) saida.push(x); // criado aqui
        });
        return saida;
    }

    function envolverSalvar(nomeFn, chave, nomeLista, pegar) {
        if (!existe(nomeFn)) return;
        var original = window[nomeFn];
        window[nomeFn] = async function () {
            try {
                var r = await cliente.from('config').select('valor').eq('chave', chave);
                if (!r.error && r.data && r.data.length && base[nomeLista]) {
                    var remoto = typeof r.data[0].valor === 'string' ? JSON.parse(r.data[0].valor) : r.data[0].valor;
                    if (Array.isArray(remoto) && JSON.stringify(remoto) !== JSON.stringify(base[nomeLista])) {
                        var lista = pegar();
                        var junto = juntar(base[nomeLista], lista, remoto);
                        lista.splice.apply(lista, [0, lista.length].concat(junto));
                        if (existe('mostrarToast')) mostrarToast('A lista tinha mudado em outro lugar (ParHub ou outro computador): juntei as duas mudanças.');
                    }
                }
            } catch (e) { console.warn('AquaControl #600: não consegui conferir a lista antes de salvar', e); }
            var ok = await original.apply(this, arguments);
            if (ok !== false) base[nomeLista] = copia(pegar());
            return ok;
        };
    }

    function envolverCarregar(nomeFn, nomeLista, pegar) {
        if (!existe(nomeFn)) return;
        var original = window[nomeFn];
        window[nomeFn] = async function () {
            var res = await original.apply(this, arguments);
            base[nomeLista] = copia(pegar());
            return res;
        };
    }

    // Roda antes do window.onload do script.js (que é quem chama carregarDados).
    window.addEventListener('load', function () {
        envolverCarregar('carregarTurmas', 'turmas', function () { return horariosConfig; });
        envolverCarregar('carregarModalidades', 'modalidades', function () { return modalidadesDisponiveis; });
        envolverCarregar('carregarProfessores', 'professores', function () { return professoresDisponiveis; });
        envolverSalvar('salvarTurmas', 'turmas', 'turmas', function () { return horariosConfig; });
        envolverSalvar('salvarModalidades', 'modalidades', 'modalidades', function () { return modalidadesDisponiveis; });
        envolverSalvar('salvarProfessores', 'professores', 'professores', function () { return professoresDisponiveis; });

        if (existe('carregarDados')) {
            var carregarDadosAntes = window.carregarDados;
            window.carregarDados = async function () {
                if (cliente && (await situacaoBanco()) === 'nao') { bloquear(); return; }
                ultimoConfereAtivo = Date.now();
                return carregarDadosAntes.apply(this, arguments);
            };
        }
        console.log('AquaControl #600 (' + VERSAO + '): banco na VPS do ParHub — ' + VPS_URL);
    });
})();

// ============================================================
// AQUACONTROL v7.2 — SUPABASE VERSION (CACHE OTIMIZADO)
// ============================================================

// ============================================================
// VERSÃO DO SISTEMA
// ============================================================
const SISTEMA_VERSAO = "7.2.20260127";

// ============================================================
// ÍCONES (Lucide) — renderiza automaticamente sempre que o DOM muda,
// sem precisar chamar manualmente em cada função de render.
// ============================================================
if (typeof lucide !== 'undefined') {
    lucide.createIcons();
    const iconObserver = new MutationObserver(() => {
        clearTimeout(window.__iconRenderTimer);
        window.__iconRenderTimer = setTimeout(() => lucide.createIcons(), 30);
    });
    document.addEventListener('DOMContentLoaded', () => {
        iconObserver.observe(document.body, { childList: true, subtree: true });
        lucide.createIcons();
    });
}

// ============================================================
// CONFIGURAÇÃO DO SUPABASE (NOVA)
// ============================================================
const SUPABASE_URL = "https://api.iaparhub.com.br/aquacontrol"; // #600: banco na VPS do ParHub (antes: Supabase)
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRpYmtyamN3dGNpbmVkaWpmdXZ0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODMxMDMwNzIsImV4cCI6MjA5ODY3OTA3Mn0.Rp4YlmeR0oWDPm7mWS3RyCHlq43W9twRz0vXk4S-M7E";

const supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
        persistSession: false,
        autoRefreshToken: false
    }
});

// ============================================================
// REALTIME — avisa o navegador quando algo muda no Supabase
// (ex: a IA do WhatsApp cria uma experimental direto no banco)
// Mais econômico em cota que ficar perguntando ao banco toda hora.
// ============================================================
function configurarRealtime() {
    supabaseClient
        .channel('aquacontrol-experimentais')
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'experimentais_futuros' }, async (payload) => {
            console.log('🔔 Nova experimental recebida via Realtime:', payload);
            await carregarExperimentais(true);
            renderizarTudo();
            renderPainelExperimentaisHoje();
            mostrarToast('<i data-lucide="bell" class="ic-sm"></i> Nova aula experimental agendada!');
        })
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'experimentais_futuros' }, async (payload) => {
            await carregarExperimentais(true);
            renderizarTudo();
            renderPainelExperimentaisHoje();
        })
        .subscribe();

    supabaseClient
        .channel('aquacontrol-reposicoes')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'reposicoes' }, async (payload) => {
            await carregarReposicoes(true);
            renderizarTudo();
        })
        .subscribe();
}

// ============================================================
// CONFIGURAÇÃO DE CACHE
// ============================================================
const CACHE_CONFIG = {
    TTL_ALUNOS: 5 * 60 * 1000,     // 5 minutos
    TTL_TURMAS: 10 * 60 * 1000,    // 10 minutos
    TTL_EXPERIMENTAIS: 2 * 60 * 1000, // 2 minutos
    TTL_HISTORICO: 30 * 60 * 1000, // 30 minutos
    MAX_HISTORICO: 100,            // Máximo de registros no histórico
    AUTO_SAVE_INTERVAL: 60 * 60 * 1000, // 1 HORA
};

// ============================================================
// FUNÇÕES DE CACHE
// ============================================================
function getCache(key) {
    try {
        const cached = localStorage.getItem(key);
        if (!cached) return null;
        const data = JSON.parse(cached);
        // Verifica se o cache expirou
        if (data.timestamp && Date.now() - data.timestamp > CACHE_CONFIG.TTL_ALUNOS) {
            localStorage.removeItem(key);
            return null;
        }
        return data.value;
    } catch (e) {
        return null;
    }
}

function setCache(key, value, ttl = CACHE_CONFIG.TTL_ALUNOS) {
    try {
        localStorage.setItem(key, JSON.stringify({
            value: value,
            timestamp: Date.now()
        }));
    } catch (e) {
        console.warn('⚠️ Erro ao salvar cache:', e);
    }
}

function clearCache() {
    const keys = ['cache_alunos', 'cache_experimentais', 'cache_turmas', 'cache_historico', 'cache_professores', 'cache_reposicoes', 'cache_modalidades'];
    keys.forEach(key => localStorage.removeItem(key));
}

// ============================================================
// DIRTY FLAGS (para controle de salvamento)
// ============================================================
let dirtyFlags = {
    alunos: false,
    turmas: false,
    experimentais: false
};

function markDirty(type) {
    dirtyFlags[type] = true;
    // Atualiza indicador visual
    updateDirtyIndicator();
}

function clearDirty(type) {
    dirtyFlags[type] = false;
    updateDirtyIndicator();
}

function hasDirty() {
    return Object.values(dirtyFlags).some(v => v === true);
}

function updateDirtyIndicator() {
    const indicator = document.getElementById('dirtyIndicator');
    if (indicator) {
        if (hasDirty()) {
            indicator.innerHTML = '● Alterações não salvas';
            indicator.style.color = '#F59E0B';
            indicator.style.display = 'inline';
        } else {
            indicator.innerHTML = '<i data-lucide="check" class="ic-sm"></i> Todos salvos';
            indicator.style.color = '#16A34A';
            if (typeof lucide !== 'undefined') lucide.createIcons();
            setTimeout(() => {
                indicator.style.display = 'none';
            }, 3000);
        }
    }
}

// ============================================================
// LISTA DE MODALIDADES
// ============================================================
let modalidadesDisponiveis = [
    "Natação Adulto",
    "Hidroginástica",
    "Natação Infantil Nível 1",
    "Natação Infantil Nível 2",
    "Natação Infantil Nível 3",
    "Natação Baby",
    "Personal Class"
];

// ============================================================
// LISTA DE PROFESSORES (persistida no Supabase, tabela config)
// ============================================================
let professoresDisponiveis = [];

async function carregarProfessores(forceRefresh = false) {
    if (!forceRefresh) {
        const cached = getCache('cache_professores');
        if (cached) {
            professoresDisponiveis = cached;
            console.log("✅ Professores carregados do CACHE:", professoresDisponiveis.length);
            return professoresDisponiveis;
        }
    }
    try {
        const { data, error } = await supabaseClient
            .from('config')
            .select('valor')
            .eq('chave', 'professores')
            .single();

        if (error) {
            await supabaseClient
                .from('config')
                .insert([{ chave: 'professores', valor: JSON.stringify(professoresDisponiveis) }]);
            setCache('cache_professores', professoresDisponiveis, CACHE_CONFIG.TTL_TURMAS);
            return professoresDisponiveis;
        }

        if (data && data.valor) {
            const lista = typeof data.valor === 'string' ? JSON.parse(data.valor) : data.valor;
            professoresDisponiveis = Array.isArray(lista) ? lista : [];
            setCache('cache_professores', professoresDisponiveis, CACHE_CONFIG.TTL_TURMAS);
            console.log("✅ Professores carregados:", professoresDisponiveis.length);
        }
        return professoresDisponiveis;
    } catch (erro) {
        console.error("❌ Erro ao carregar professores:", erro);
        const cached = getCache('cache_professores');
        if (cached) { professoresDisponiveis = cached; }
        return professoresDisponiveis;
    }
}

async function salvarProfessores() {
    try {
        const { error } = await supabaseClient
            .from('config')
            .update({
                valor: JSON.stringify(professoresDisponiveis),
                ultima_atualizacao: new Date().toISOString()
            })
            .eq('chave', 'professores');
        if (error) throw error;
        setCache('cache_professores', professoresDisponiveis, CACHE_CONFIG.TTL_TURMAS);
        console.log("✅ Professores salvos:", professoresDisponiveis.length);
        return true;
    } catch (erro) {
        console.error("❌ Erro ao salvar professores:", erro);
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> Erro ao salvar professor. Tente novamente.', 'erro');
        return false;
    }
}

// Abre um prompt simples pra cadastrar professor novo a partir de qualquer select
async function cadastrarNovoProfessorInline(selectEl, valorAnterior) {
    const nome = prompt('Nome do novo professor:');
    if (!nome || !nome.trim()) {
        selectEl.value = valorAnterior; // cancelou — volta pro valor de antes
        return;
    }
    const nomeLimpo = nome.trim();
    if (professoresDisponiveis.includes(nomeLimpo)) {
        alert(`O professor "${nomeLimpo}" já está cadastrado! Selecionando ele na lista.`);
    } else {
        professoresDisponiveis.push(nomeLimpo);
        professoresDisponiveis.sort();
        const ok = await salvarProfessores();
        if (!ok) { selectEl.value = valorAnterior; return; }
        mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Professor "${nomeLimpo}" cadastrado!`);
    }
    // Repopula todos os selects de professor visíveis; o que disparou a ação já fica com o nome novo selecionado
    document.querySelectorAll('.professor-select-field').forEach(sel => {
        const valorParaEsseSelect = sel === selectEl ? nomeLimpo : sel.value;
        sel.innerHTML = renderOpcoesProfessor(valorParaEsseSelect);
    });
}

function renderOpcoesProfessor(valorSelecionado) {
    const semProfessor = `<option value="" ${!valorSelecionado ? 'selected' : ''}>— Sem professor definido —</option>`;
    const opcoes = professoresDisponiveis.map(p => `<option value="${p}" ${valorSelecionado === p ? 'selected' : ''}>${p}</option>`).join('');
    const criarNovo = `<option value="__novo__"><i data-lucide="plus" class="ic-sm"></i> Cadastrar novo professor...</option>`;
    return semProfessor + opcoes + criarNovo;
}

// Handler chamado pelo onchange do select de professor — se escolher "cadastrar novo", abre o prompt
function onProfessorSelectChange(selectEl) {
    if (selectEl.value === '__novo__') {
        // valor anterior = a opção que não é "__novo__" que estava marcada antes (fica em branco se não achar)
        const valorAnterior = selectEl.dataset.valorAnterior || '';
        cadastrarNovoProfessorInline(selectEl, valorAnterior);
    } else {
        selectEl.dataset.valorAnterior = selectEl.value;
    }
}

// ============================================================
// GRADE HORÁRIA
// ============================================================
let horariosConfig = [
    { id: 1, modalidade: "Natação Adulto", dias: ["Segunda","Quarta","Sexta"], horario: "06:00-06:40", capacidade: 10, turno: "manha" },
    { id: 2, modalidade: "Natação Adulto", dias: ["Segunda","Quarta","Sexta"], horario: "13:30-14:10", capacidade: 10, turno: "tarde" },
    { id: 3, modalidade: "Natação Adulto", dias: ["Segunda","Quarta","Sexta"], horario: "21:20-22:00", capacidade: 10, turno: "noite" },
    { id: 4, modalidade: "Natação Adulto", dias: ["Sexta"], horario: "11:30-12:10", capacidade: 10, turno: "tarde" },
    { id: 5, modalidade: "Natação Adulto", dias: ["Terça","Quinta"], horario: "06:00-06:40", capacidade: 10, turno: "manha" },
    { id: 6, modalidade: "Natação Adulto", dias: ["Terça","Quinta"], horario: "07:30-08:10", capacidade: 10, turno: "manha" },
    { id: 7, modalidade: "Natação Adulto", dias: ["Terça","Quinta"], horario: "15:10-15:50", capacidade: 10, turno: "tarde" },
    { id: 8, modalidade: "Natação Adulto", dias: ["Terça","Quinta"], horario: "17:00-17:40", capacidade: 10, turno: "noite" },
    { id: 9, modalidade: "Natação Adulto", dias: ["Terça","Quinta"], horario: "21:20-22:00", capacidade: 10, turno: "noite" },
    { id: 10, modalidade: "Natação Adulto", dias: ["Sábado"], horario: "07:00-07:40", capacidade: 10, turno: "sabado" },
    { id: 11, modalidade: "Natação Adulto", dias: ["Sábado"], horario: "10:25-11:05", capacidade: 10, turno: "sabado" },
    { id: 12, modalidade: "Natação Adulto", dias: ["Sábado"], horario: "13:00-13:40", capacidade: 10, turno: "sabado" },
    { id: 13, modalidade: "Natação Adulto", dias: ["Sábado"], horario: "15:25-16:05", capacidade: 10, turno: "sabado" },
    { id: 14, modalidade: "Hidroginástica", dias: ["Segunda","Quarta","Sexta"], horario: "06:45-07:25", capacidade: 30, turno: "manha" },
    { id: 15, modalidade: "Hidroginástica", dias: ["Segunda","Quarta","Sexta"], horario: "07:30-08:10", capacidade: 30, turno: "manha" },
    { id: 16, modalidade: "Hidroginástica", dias: ["Segunda","Quarta","Sexta"], horario: "16:10-16:50", capacidade: 30, turno: "tarde" },
    { id: 17, modalidade: "Hidroginástica", dias: ["Segunda","Quarta","Sexta"], horario: "18:55-19:35", capacidade: 30, turno: "noite" },
    { id: 18, modalidade: "Hidroginástica", dias: ["Terça","Quinta"], horario: "06:45-07:25", capacidade: 30, turno: "manha" },
    { id: 19, modalidade: "Hidroginástica", dias: ["Terça","Quinta"], horario: "10:50-11:30", capacidade: 30, turno: "tarde" },
    { id: 20, modalidade: "Hidroginástica", dias: ["Terça","Quinta"], horario: "16:10-16:50", capacidade: 30, turno: "tarde" },
    { id: 21, modalidade: "Hidroginástica", dias: ["Terça","Quinta"], horario: "19:20-20:00", capacidade: 30, turno: "noite" },
    { id: 22, modalidade: "Hidroginástica", dias: ["Sábado"], horario: "07:45-08:25", capacidade: 40, turno: "sabado" },
    { id: 23, modalidade: "Natação Infantil Nível 2", dias: ["Segunda","Quarta","Sexta"], horario: "08:20-09:00", capacidade: 12, turno: "manha" },
    { id: 24, modalidade: "Natação Infantil Nível 2", dias: ["Segunda","Quarta","Sexta"], horario: "15:10-15:50", capacidade: 12, turno: "tarde" },
    { id: 25, modalidade: "Natação Infantil Nível 2", dias: ["Segunda","Quarta","Sexta"], horario: "18:10-18:50", capacidade: 12, turno: "noite" },
    { id: 26, modalidade: "Natação Infantil Nível 2", dias: ["Terça","Quinta"], horario: "08:20-09:00", capacidade: 12, turno: "manha" },
    { id: 27, modalidade: "Natação Infantil Nível 2", dias: ["Terça","Quinta"], horario: "13:30-14:10", capacidade: 12, turno: "tarde" },
    { id: 28, modalidade: "Natação Infantil Nível 2", dias: ["Sábado"], horario: "13:40-14:20", capacidade: 15, turno: "sabado" },
    { id: 29, modalidade: "Natação Infantil Nível 1", dias: ["Segunda","Quarta","Sexta"], horario: "09:05-09:35", capacidade: 12, turno: "manha" },
    { id: 30, modalidade: "Natação Infantil Nível 1", dias: ["Segunda","Quarta","Sexta"], horario: "11:00-11:30", capacidade: 12, turno: "tarde" },
    { id: 31, modalidade: "Natação Infantil Nível 1", dias: ["Segunda","Quarta","Sexta"], horario: "13:00-13:30", capacidade: 12, turno: "tarde" },
    { id: 32, modalidade: "Natação Infantil Nível 1", dias: ["Segunda","Quarta","Sexta"], horario: "14:40-15:10", capacidade: 12, turno: "tarde" },
    { id: 33, modalidade: "Natação Infantil Nível 1", dias: ["Segunda","Quarta","Sexta"], horario: "17:35-18:05", capacidade: 12, turno: "noite" },
    { id: 34, modalidade: "Natação Infantil Nível 1", dias: ["Segunda","Quarta","Sexta"], horario: "20:20-20:50", capacidade: 12, turno: "noite" },
    { id: 35, modalidade: "Natação Infantil Nível 1", dias: ["Segunda","Quarta","Sexta"], horario: "20:50-21:20", capacidade: 12, turno: "noite" },
    { id: 36, modalidade: "Natação Infantil Nível 1", dias: ["Terça","Quinta"], horario: "09:05-09:35", capacidade: 12, turno: "manha" },
    { id: 37, modalidade: "Natação Infantil Nível 1", dias: ["Terça","Quinta"], horario: "10:15-10:45", capacidade: 12, turno: "tarde" },
    { id: 38, modalidade: "Natação Infantil Nível 1", dias: ["Terça","Quinta"], horario: "13:00-13:30", capacidade: 12, turno: "tarde" },
    { id: 39, modalidade: "Natação Baby", dias: ["Segunda","Quarta","Sexta"], horario: "17:00-17:30", capacidade: 18, turno: "noite" },
    { id: 40, modalidade: "Natação Infantil Nível 1", dias: ["Terça","Quinta"], horario: "17:40-18:10", capacidade: 12, turno: "noite" },
    { id: 41, modalidade: "Natação Infantil Nível 1", dias: ["Terça","Quinta"], horario: "18:45-19:15", capacidade: 12, turno: "noite" },
    { id: 42, modalidade: "Natação Infantil Nível 1", dias: ["Terça","Quinta"], horario: "20:45-21:15", capacidade: 12, turno: "noite" },
    { id: 43, modalidade: "Natação Infantil Nível 1", dias: ["Sábado"], horario: "08:40-09:10", capacidade: 14, turno: "sabado" },
    { id: 44, modalidade: "Natação Infantil Nível 1", dias: ["Sábado"], horario: "09:50-10:20", capacidade: 14, turno: "sabado" },
    { id: 45, modalidade: "Natação Infantil Nível 1", dias: ["Sábado"], horario: "11:45-12:15", capacidade: 14, turno: "sabado" },
    { id: 46, modalidade: "Natação Infantil Nível 1", dias: ["Sábado"], horario: "14:55-15:25", capacidade: 14, turno: "sabado" },
    { id: 47, modalidade: "Natação Infantil Nível 3", dias: ["Segunda","Quarta","Sexta"], horario: "09:40-10:20", capacidade: 12, turno: "manha" },
    { id: 48, modalidade: "Natação Baby", dias: ["Segunda","Quarta","Sexta"], horario: "10:25-10:55", capacidade: 18, turno: "tarde" },
    { id: 49, modalidade: "Natação Baby", dias: ["Segunda","Quarta","Sexta"], horario: "14:10-14:40", capacidade: 18, turno: "tarde" },
    { id: 50, modalidade: "Natação Baby", dias: ["Segunda","Quarta","Sexta"], horario: "19:50-20:20", capacidade: 18, turno: "noite" },
    { id: 51, modalidade: "Natação Baby", dias: ["Terça","Quinta"], horario: "09:40-10:10", capacidade: 18, turno: "manha" },
    { id: 52, modalidade: "Natação Baby", dias: ["Terça","Quinta"], horario: "14:10-14:40", capacidade: 18, turno: "tarde" },
    { id: 53, modalidade: "Natação Baby", dias: ["Terça","Quinta"], horario: "18:10-18:40", capacidade: 18, turno: "noite" },
    { id: 54, modalidade: "Natação Baby", dias: ["Terça","Quinta"], horario: "20:15-20:45", capacidade: 18, turno: "noite" },
    { id: 55, modalidade: "Natação Baby", dias: ["Sábado"], horario: "09:15-09:45", capacidade: 20, turno: "sabado" },
    { id: 56, modalidade: "Natação Baby", dias: ["Sábado"], horario: "11:10-11:40", capacidade: 20, turno: "sabado" },
    { id: 57, modalidade: "Natação Baby", dias: ["Sábado"], horario: "14:20-14:50", capacidade: 20, turno: "sabado" },
    { id: 58, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "06:00-07:00", capacidade: 3, turno: "manha" },
    { id: 59, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "07:00-08:00", capacidade: 3, turno: "manha" },
    { id: 60, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "08:00-09:00", capacidade: 3, turno: "manha" },
    { id: 61, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "09:00-10:00", capacidade: 3, turno: "manha" },
    { id: 62, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "10:00-11:00", capacidade: 3, turno: "tarde" },
    { id: 63, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "11:00-12:00", capacidade: 3, turno: "tarde" },
    { id: 64, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "12:00-13:00", capacidade: 3, turno: "tarde" },
    { id: 65, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "13:00-14:00", capacidade: 3, turno: "tarde" },
    { id: 66, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "14:00-15:00", capacidade: 3, turno: "tarde" },
    { id: 67, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "15:00-16:00", capacidade: 3, turno: "tarde" },
    { id: 68, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "16:00-17:00", capacidade: 3, turno: "tarde" },
    { id: 69, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "17:00-18:00", capacidade: 3, turno: "noite" },
    { id: 70, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "18:00-19:00", capacidade: 3, turno: "noite" },
    { id: 71, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "19:00-20:00", capacidade: 3, turno: "noite" },
    { id: 72, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "20:00-21:00", capacidade: 3, turno: "noite" },
    { id: 73, modalidade: "Personal Class", dias: ["Segunda","Terça","Quarta","Quinta","Sexta"], horario: "21:00-22:00", capacidade: 3, turno: "noite" },
    { id: 74, modalidade: "Personal Class", dias: ["Sábado"], horario: "07:00-08:00", capacidade: 3, turno: "manha" },
    { id: 75, modalidade: "Personal Class", dias: ["Sábado"], horario: "08:00-09:00", capacidade: 3, turno: "manha" },
    { id: 76, modalidade: "Personal Class", dias: ["Sábado"], horario: "09:00-10:00", capacidade: 3, turno: "manha" },
    { id: 77, modalidade: "Personal Class", dias: ["Sábado"], horario: "10:00-11:00", capacidade: 3, turno: "manha" },
    { id: 78, modalidade: "Personal Class", dias: ["Sábado"], horario: "11:00-12:00", capacidade: 3, turno: "manha" },
    { id: 79, modalidade: "Natação Infantil Nível 1", dias: ["Terça","Quinta"], horario: "14:50-15:20", capacidade: 10, turno: "tarde" },
    { id: 80, modalidade: "Natação Adulto", dias: ["Sábado"], horario: "07:00-08:00", capacidade: 3, turno: "manha" },
    { id: 81, modalidade: "Personal Class", dias: ["Segunda","Quarta","Sexta"], horario: "14:30-15:30", capacidade: 3, turno: "tarde" }
];

horariosConfig = horariosConfig.map(h => {
    const horaInicio = parseInt(h.horario.split('-')[0].split(':')[0]);
    if (horaInicio >= 17 && h.turno !== 'sabado') {
        h.turno = "noite";
    }
    return h;
});

// ============================================================
// ESTADOS GLOBAIS
// ============================================================
let alunos = [];
let experimentais = [];
let studentIdCounter = 1000;
let historicoFaltasExperimentais = {};

let activeFilters = { modalidade: 'TODAS', turno: 'TODOS', ocupacao: 'TODOS', dias: [] };
const diasMap = { 'Segunda': 'seg', 'Terça': 'ter', 'Quarta': 'qua', 'Quinta': 'qui', 'Sexta': 'sex', 'Sábado': 'sab' };
const diasPtBr = ["Domingo","Segunda","Terça","Quarta","Quinta","Sexta","Sábado"];

// ============================================================
// LOGIN
// ============================================================
const MASTER_PASSWORD = "aqua123";

function checkPassword() {
    if (document.getElementById("passwordInput").value === MASTER_PASSWORD) {
        localStorage.setItem("aqua_authenticated", "true");
        localStorage.setItem("aqua_versao", SISTEMA_VERSAO);
        document.getElementById("loginScreen").style.display = "none";
        document.getElementById("appContainer").style.display = "block";
        carregarDados();
    } else {
        document.getElementById("loginError").style.display = "block";
    }
}

function handleKeyPress(e) {
    if (e.key === "Enter") checkPassword();
}

function logout() {
    localStorage.removeItem("aqua_authenticated");
    location.reload();
}

// ============================================================
// FUNÇÕES DE BANCO DE DADOS (SUPABASE) COM CACHE
// ============================================================

async function carregarAlunos(forceRefresh = false) {
    // Verifica cache primeiro
    if (!forceRefresh) {
        const cached = getCache('cache_alunos');
        if (cached) {
            alunos = cached;
            // Atualiza contador
            if (alunos.length > 0) {
                const maxCodigo = Math.max(...alunos.map(a => Number(a.codigo) || 0));
                studentIdCounter = Math.max(maxCodigo + 1, 1000);
            }
            console.log("✅ Alunos carregados do CACHE:", alunos.length);
            return alunos;
        }
    }

    try {
        console.log("🔄 Buscando alunos do Supabase...");
        const { data, error } = await supabaseClient
            .from('alunos')
            .select('*')
            .order('codigo', { ascending: true })
            .limit(1000); // Limite de segurança
        
        if (error) throw error;
        alunos = (data || []).filter(a => a.id != null);
        if (alunos.length > 0) {
            const maxCodigo = Math.max(...alunos.map(a => Number(a.codigo) || 0));
            studentIdCounter = Math.max(maxCodigo + 1, 1000);
        }
        
        // Salva no cache
        setCache('cache_alunos', alunos);
        console.log("✅ Alunos carregados do Supabase:", alunos.length);
        return alunos;
    } catch (erro) {
        console.error("❌ Erro ao carregar alunos:", erro);
        // Tenta cache como fallback
        const cached = getCache('cache_alunos');
        if (cached) {
            alunos = cached;
            console.log("⚠️ Usando cache (fallback):", alunos.length);
            return alunos;
        }
        alunos = [];
        return [];
    }
}

async function salvarAluno(aluno) {
    try {
        console.log("📤 Salvando aluno:", aluno);
        
        // VALIDAR DADOS OBRIGATÓRIOS
        if (!aluno.nome) throw new Error('Nome é obrigatório');
        if (!aluno.telefone) throw new Error('Telefone é obrigatório');
        if (!aluno.codigo || isNaN(aluno.codigo)) {
            throw new Error('Código inválido ou não informado');
        }
        
        // GARANTIR QUE O CÓDIGO É NÚMERO
        aluno.codigo = parseInt(aluno.codigo);
        
        // GARANTIR QUE OS DIAS SÃO NÚMEROS OU NULL
        ['seg','ter','qua','qui','sex','sab'].forEach(dia => {
            if (aluno[dia]) {
                aluno[dia] = parseInt(aluno[dia]);
            } else {
                aluno[dia] = null;
            }
        });
        
        let resultado;
        
        if (aluno.id) {
            // UPDATE - TEM ID
            console.log("📤 Atualizando aluno (com ID):", aluno);
            
            resultado = await supabaseClient
                .from('alunos')
                .update(aluno)
                .eq('id', aluno.id)
                .select();
        } else {
            // INSERT - REMOVER O ID!
            const { id, ...alunoParaSalvar } = aluno;
            
            console.log("📤 Inserindo aluno (SEM ID):", alunoParaSalvar);
            
            resultado = await supabaseClient
                .from('alunos')
                .insert([alunoParaSalvar])
                .select();
        }
        
        if (resultado.error) {
            console.error("❌ Erro do Supabase:", resultado.error);
            throw resultado.error;
        }
        
        console.log("✅ Resposta:", resultado.data);
        
        if (resultado.data && resultado.data.length > 0) {
            const saved = resultado.data[0];
            if (!aluno.id) {
                aluno.id = saved.id;
                console.log("✅ Aluno inserido com ID:", aluno.id);
            }
        }
        
        // Atualiza cache
        const cached = getCache('cache_alunos') || [];
        const index = cached.findIndex(a => a.id === aluno.id);
        if (index !== -1) {
            cached[index] = aluno;
        } else {
            cached.push(aluno);
        }
        setCache('cache_alunos', cached);
        markDirty('alunos');
        
        return aluno;
    } catch (erro) {
        console.error("❌ Erro ao salvar aluno:", erro);
        throw erro;
    }
}

async function excluirAluno(id) {
    try {
        if (!id) throw new Error('ID inválido');
        const { error } = await supabaseClient
            .from('alunos')
            .delete()
            .eq('id', id);
        if (error) throw error;
        
        // Remove do cache
        const cached = getCache('cache_alunos') || [];
        const filtered = cached.filter(a => a.id !== id);
        setCache('cache_alunos', filtered);
        markDirty('alunos');
        
        console.log("✅ Aluno excluído:", id);
        return true;
    } catch (erro) {
        console.error("❌ Erro ao excluir aluno:", erro);
        return false;
    }
}

// ============================================================
// FUNÇÕES DE EXPERIMENTAIS - COM CACHE
// ============================================================

async function carregarExperimentais(forceRefresh = false) {
    // Verifica cache primeiro
    if (!forceRefresh) {
        const cached = getCache('cache_experimentais');
        if (cached) {
            experimentais = cached;
            console.log("✅ Experimentais carregados do CACHE:", experimentais.length);
            return experimentais;
        }
    }

    try {
        console.log("🔄 Carregando experimentais do Supabase...");
        
        const { data, error } = await supabaseClient
            .from('experimentais_futuros')
            .select('*')
            .eq('status', 'agendado') // só o que ainda está pendente — resolvidas já saem daqui (ver excluirExperimental em marcarPresencaExp)
            .order('data_agendada', { ascending: true })
            .order('id', { ascending: false })
            .limit(500); // folga bem maior que o necessário, agora que a tabela não acumula mais lixo
        
        if (error) {
            console.error("❌ Erro ao carregar:", error);
            throw error;
        }
        
        // Converter nomes dos campos
        experimentais = (data || []).map(exp => ({
            id: exp.id,
            nome: exp.nome || '',
            telefone: exp.telefone || '',
            dataAgendada: exp.data_agendada || '',
            horario_id: exp.horario_id || null,
            dia: exp.dia_semana || '',
            status: exp.status || 'agendado',
            modalidade: exp.modalidade || ''
        }));
        
        // Salva no cache
        setCache('cache_experimentais', experimentais, CACHE_CONFIG.TTL_EXPERIMENTAIS);
        console.log("✅ Experimentais carregados:", experimentais.length);
        
        return experimentais;
    } catch (erro) {
        console.error("❌ Erro ao carregar:", erro);
        // Tenta cache como fallback
        const cached = getCache('cache_experimentais');
        if (cached) {
            experimentais = cached;
            console.log("⚠️ Usando cache (fallback):", experimentais.length);
            return experimentais;
        }
        experimentais = [];
        return [];
    }
}

// ============================================================
// AULAS DE REPOSIÇÃO
// ============================================================
let reposicoes = [];

async function carregarReposicoes(forceRefresh = false) {
    if (!forceRefresh) {
        const cached = getCache('cache_reposicoes');
        if (cached) {
            reposicoes = cached;
            console.log("✅ Reposições carregadas do CACHE:", reposicoes.length);
            return reposicoes;
        }
    }
    try {
        const { data, error } = await supabaseClient
            .from('reposicoes')
            .select('*')
            .order('data', { ascending: true })
            .limit(500);
        if (error) throw error;

        reposicoes = (data || []).map(r => ({
            id: r.id,
            alunoNome: r.aluno_nome || '',
            alunoTelefone: r.aluno_telefone || '',
            alunoCodigo: r.aluno_codigo || null,
            horario_id: r.horario_id,
            data: r.data,
            criadoEm: r.criado_em || ''
        }));
        setCache('cache_reposicoes', reposicoes, CACHE_CONFIG.TTL_EXPERIMENTAIS);
        console.log("✅ Reposições carregadas:", reposicoes.length);
        return reposicoes;
    } catch (erro) {
        console.error("❌ Erro ao carregar reposições:", erro);
        const cached = getCache('cache_reposicoes');
        if (cached) { reposicoes = cached; }
        else { reposicoes = []; }
        return reposicoes;
    }
}

async function salvarReposicaoNova(rep) {
    try {
        const { data, error } = await supabaseClient
            .from('reposicoes')
            .insert([{
                aluno_nome: rep.alunoNome,
                aluno_telefone: rep.alunoTelefone,
                aluno_codigo: rep.alunoCodigo || null,
                horario_id: rep.horario_id,
                data: rep.data
            }])
            .select();
        if (error) throw error;
        if (data && data[0]) {
            reposicoes.push({
                id: data[0].id,
                alunoNome: data[0].aluno_nome,
                alunoTelefone: data[0].aluno_telefone,
                alunoCodigo: data[0].aluno_codigo,
                horario_id: data[0].horario_id,
                data: data[0].data,
                criadoEm: data[0].criado_em
            });
            setCache('cache_reposicoes', reposicoes, CACHE_CONFIG.TTL_EXPERIMENTAIS);
        }
        return true;
    } catch (erro) {
        console.error("❌ Erro ao salvar reposição:", erro);
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> Erro ao marcar reposição. Tente novamente.', 'erro');
        return false;
    }
}

async function excluirReposicao(id) {
    try {
        const { error } = await supabaseClient.from('reposicoes').delete().eq('id', id);
        if (error) throw error;
        reposicoes = reposicoes.filter(r => r.id !== id);
        setCache('cache_reposicoes', reposicoes, CACHE_CONFIG.TTL_EXPERIMENTAIS);
        renderizarTudo();
        mostrarToast('<i data-lucide="check" class="ic-sm"></i> Reposição removida!');
    } catch (erro) {
        console.error("❌ Erro ao excluir reposição:", erro);
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> Erro ao remover reposição.', 'erro');
    }
}

// Passo 1: buscar aluno já cadastrado pra confirmar antes de marcar a reposição
function abrirMarcarReposicao() {
    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    titulo.innerHTML = '<i data-lucide="refresh-cw" class="ic-sm"></i> Marcar Aula de Reposição';
    corpo.innerHTML = `
        <div style="max-width:500px;margin:0 auto;">
            <div style="margin-bottom:15px;padding:12px;background:#E0F4FC;border-radius:8px;color:#006FA6;font-size:0.85rem;">
                <i data-lucide="lightbulb" class="ic-sm"></i> Busque o aluno pelo nome, código ou telefone. Você vai confirmar o nome antes de marcar a reposição.
            </div>
            <input type="text" id="reposicaoBuscaAluno" class="search-input-field" style="width:100%;padding:10px;margin-bottom:10px;" placeholder="Buscar por nome, código ou telefone..." oninput="renderResultadosBuscaReposicao()">
            <div id="reposicaoResultadosBusca" style="max-height:300px;overflow-y:auto;"></div>
        </div>
    `;
    modal.classList.add('active');
}

function renderResultadosBuscaReposicao() {
    const termo = document.getElementById('reposicaoBuscaAluno')?.value.toLowerCase().trim() || '';
    const container = document.getElementById('reposicaoResultadosBusca');
    if (!container) return;
    if (!termo) { container.innerHTML = ''; return; }
    const encontrados = alunos.filter(a =>
        String(a.nome || '').toLowerCase().includes(termo) ||
        String(a.codigo || '').includes(termo) ||
        String(a.telefone || '').includes(termo)
    ).slice(0, 15);
    if (encontrados.length === 0) {
        container.innerHTML = '<div style="text-align:center;padding:15px;color:#9CA3AF;">Nenhum aluno encontrado.</div>';
        return;
    }
    container.innerHTML = encontrados.map(a => `
        <div onclick="confirmarAlunoReposicao(${a.codigo}, '${String(a.nome).replace(/'/g, "\\'")}', '${a.telefone}')"
             style="padding:10px;border:1px solid #E2E8F0;border-radius:8px;margin-bottom:6px;cursor:pointer;">
            <div style="font-weight:bold;">${a.nome}</div>
            <div style="font-size:0.8rem;color:#4B5563;">Código: ${a.codigo} · <i data-lucide="phone" class="ic-sm"></i> ${a.telefone}</div>
        </div>
    `).join('');
}

// Passo 2: confirmar o aluno certo antes de prosseguir
function confirmarAlunoReposicao(codigo, nome, telefone) {
    if (!confirm(`Confirma que a reposição é para:\n\n${nome}\nCódigo: ${codigo}\nTelefone: ${telefone}\n\nEstá correto?`)) {
        return;
    }
    abrirEscolherTurmaReposicao(codigo, nome, telefone);
}

// Passo 3: escolher turma e data da reposição
function abrirEscolherTurmaReposicao(codigo, nome, telefone) {
    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    titulo.innerHTML = `<i data-lucide="refresh-cw" class="ic-sm"></i> Reposição de ${nome}`;
    const turmasOrdenadas = [...horariosConfig].sort((a,b) => a.modalidade.localeCompare(b.modalidade) || horarioParaMinutos(a.horario) - horarioParaMinutos(b.horario));
    corpo.innerHTML = `
        <div style="max-width:500px;margin:0 auto;">
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;">Turma da reposição:</label>
                <select id="repTurmaId" class="form-select-field" style="width:100%;padding:10px;">
                    ${turmasOrdenadas.map(h => `<option value="${h.id}">${h.modalidade} — ${h.horario} (${h.dias.join('/')})</option>`).join('')}
                </select>
            </div>
            <div style="margin-bottom:20px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;">Data da reposição:</label>
                <input type="date" id="repData" class="search-input-field" style="width:100%;padding:10px;" value="${formatarDataISO()}">
            </div>
            <div class="form-actions-row" style="display:flex;gap:10px;justify-content:flex-end;">
                <button class="btn-save-modal" onclick="salvarReposicaoFinal(${codigo}, '${nome.replace(/'/g, "\\'")}', '${telefone}')" style="background:#006FA6;"><i data-lucide="check" class="ic-sm"></i> Marcar Reposição</button>
                <button class="btn-discard-modal" onclick="fecharSuperModal()">Cancelar</button>
            </div>
        </div>
    `;
    modal.classList.add('active');
}

async function salvarReposicaoFinal(codigo, nome, telefone) {
    const horarioId = parseInt(document.getElementById('repTurmaId').value);
    const data = document.getElementById('repData').value;
    if (!data) { alert('Escolha a data da reposição!'); return; }
    const ok = await salvarReposicaoNova({
        alunoNome: nome,
        alunoTelefone: telefone,
        alunoCodigo: codigo,
        horario_id: horarioId,
        data: data
    });
    if (ok) {
        fecharSuperModal();
        renderizarTudo();
        mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Reposição de ${nome} marcada!`);
    }
}

// ============================================================
// PERSISTÊNCIA DE MODALIDADES (antes só vivia na memória — corrigido)
// ============================================================
async function carregarModalidades(forceRefresh = false) {
    if (!forceRefresh) {
        const cached = getCache('cache_modalidades');
        if (cached && cached.length > 0) {
            modalidadesDisponiveis = cached;
            console.log("✅ Modalidades carregadas do CACHE:", modalidadesDisponiveis.length);
            return modalidadesDisponiveis;
        }
    }
    try {
        const { data, error } = await supabaseClient
            .from('config')
            .select('valor')
            .eq('chave', 'modalidades')
            .single();

        if (error) {
            // Primeira vez — cria a config com a lista padrão que já está em memória
            await supabaseClient
                .from('config')
                .insert([{ chave: 'modalidades', valor: JSON.stringify(modalidadesDisponiveis) }]);
            setCache('cache_modalidades', modalidadesDisponiveis, CACHE_CONFIG.TTL_TURMAS);
            return modalidadesDisponiveis;
        }

        if (data && data.valor) {
            const lista = typeof data.valor === 'string' ? JSON.parse(data.valor) : data.valor;
            if (Array.isArray(lista) && lista.length > 0) {
                modalidadesDisponiveis = lista;
                setCache('cache_modalidades', modalidadesDisponiveis, CACHE_CONFIG.TTL_TURMAS);
                console.log("✅ Modalidades carregadas:", modalidadesDisponiveis.length);
            }
        }
        return modalidadesDisponiveis;
    } catch (erro) {
        console.error("❌ Erro ao carregar modalidades:", erro);
        const cached = getCache('cache_modalidades');
        if (cached) { modalidadesDisponiveis = cached; }
        return modalidadesDisponiveis;
    }
}

async function salvarModalidades() {
    try {
        const { error } = await supabaseClient
            .from('config')
            .update({
                valor: JSON.stringify(modalidadesDisponiveis),
                ultima_atualizacao: new Date().toISOString()
            })
            .eq('chave', 'modalidades');
        if (error) throw error;
        setCache('cache_modalidades', modalidadesDisponiveis, CACHE_CONFIG.TTL_TURMAS);
        console.log("✅ Modalidades salvas:", modalidadesDisponiveis.length);
        return true;
    } catch (erro) {
        console.error("❌ Erro ao salvar modalidades:", erro);
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> Erro ao salvar modalidade. Tente novamente.', 'erro');
        return false;
    }
}

async function salvarExperimental(exp) {
    try {
        console.log("📤 Salvando experimental:", exp);
        
        // Validar
        if (!exp.nome) throw new Error('Nome é obrigatório');
        if (!exp.telefone) throw new Error('Telefone é obrigatório');
        if (!exp.dataAgendada) throw new Error('Data é obrigatória');
        if (!exp.horario_id) throw new Error('Horário é obrigatório');
        
        // Preparar dados
        const expParaSalvar = {
            nome: exp.nome,
            telefone: exp.telefone,
            data_agendada: exp.dataAgendada,
            horario_id: exp.horario_id,
            dia_semana: exp.dia || '',
            status: exp.status || 'agendado',
            modalidade: exp.modalidade || ''
        };
        
        let resultado;
        
        if (exp.id) {
            // UPDATE
            resultado = await supabaseClient
                .from('experimentais_futuros')
                .update(expParaSalvar)
                .eq('id', exp.id)
                .select();
        } else {
            // INSERT
            resultado = await supabaseClient
                .from('experimentais_futuros')
                .insert([expParaSalvar])
                .select();
        }
        
        if (resultado.error) {
            console.error("❌ Erro do Supabase:", resultado.error);
            throw resultado.error;
        }
        
        if (resultado.data && resultado.data.length > 0) {
            const saved = resultado.data[0];
            const result = {
                id: saved.id,
                nome: saved.nome,
                telefone: saved.telefone,
                dataAgendada: saved.data_agendada || exp.dataAgendada,
                horario_id: saved.horario_id,
                dia: saved.dia_semana || '',
                status: saved.status || 'agendado',
                modalidade: saved.modalidade || ''
            };
            
            // Atualiza cache
            const cached = getCache('cache_experimentais') || [];
            const index = cached.findIndex(e => e.id === result.id);
            if (index !== -1) {
                cached[index] = result;
            } else {
                cached.push(result);
            }
            setCache('cache_experimentais', cached, CACHE_CONFIG.TTL_EXPERIMENTAIS);
            markDirty('experimentais');
            
            return result;
        }
        
        return exp;
    } catch (erro) {
        console.error("❌ Erro ao salvar:", erro);
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> Erro ao salvar: ' + (erro.message || 'Erro desconhecido'), 'erro');
        throw erro;
    }
}

async function excluirExperimental(id) {
    try {
        if (!id) throw new Error('ID inválido');
        
        const { error } = await supabaseClient
            .from('experimentais_futuros')
            .delete()
            .eq('id', id);
        
        if (error) throw error;
        
        // Remove do cache
        const cached = getCache('cache_experimentais') || [];
        const filtered = cached.filter(e => e.id !== id);
        setCache('cache_experimentais', filtered, CACHE_CONFIG.TTL_EXPERIMENTAIS);
        markDirty('experimentais');
        
        console.log("✅ Experimental excluído:", id);
        return true;
    } catch (erro) {
        console.error("❌ Erro ao excluir:", erro);
        return false;
    }
}

async function salvarHistoricoExperimental(item) {
    try {
        // Limitar quantidade de registros no histórico
        const { error } = await supabaseClient
            .from('historico_experimentais')
            .insert([item]);
        if (error) throw error;
        console.log("✅ Histórico salvo:", item.nome);
        return true;
    } catch (erro) {
        console.error("❌ Erro ao salvar histórico:", erro);
        return false;
    }
}

async function carregarHistoricoExperimental(forceRefresh = false) {
    // Verifica cache primeiro
    if (!forceRefresh) {
        const cached = getCache('cache_historico');
        if (cached) {
            console.log("✅ Histórico carregado do CACHE:", cached.length);
            return cached;
        }
    }

    try {
        const { data, error } = await supabaseClient
            .from('historico_experimentais')
            .select('*')
            .order('timestamp', { ascending: false })
            .limit(CACHE_CONFIG.MAX_HISTORICO);
        
        if (error) throw error;
        
        const result = data || [];
        setCache('cache_historico', result, CACHE_CONFIG.TTL_HISTORICO);
        console.log("✅ Histórico carregado:", result.length);
        return result;
    } catch (erro) {
        console.error("❌ Erro ao carregar histórico:", erro);
        const cached = getCache('cache_historico');
        if (cached) return cached;
        return [];
    }
}

async function carregarTurmas(forceRefresh = false) {
    // Verifica cache primeiro
    if (!forceRefresh) {
        const cached = getCache('cache_turmas');
        if (cached) {
            horariosConfig = cached;
            console.log("✅ Turmas carregadas do CACHE:", horariosConfig.length);
            return horariosConfig;
        }
    }

    try {
        const { data, error } = await supabaseClient
            .from('config')
            .select('valor')
            .eq('chave', 'turmas')
            .single();
        
        if (error) {
            // Se não existe, cria
            await supabaseClient
                .from('config')
                .insert([{ chave: 'turmas', valor: JSON.stringify(horariosConfig) }]);
            console.log("✅ Configuração de turmas criada");
            setCache('cache_turmas', horariosConfig, CACHE_CONFIG.TTL_TURMAS);
            return horariosConfig;
        }
        
        if (data && data.valor) {
            const turmas = typeof data.valor === 'string' ? JSON.parse(data.valor) : data.valor;
            if (turmas && turmas.length > 0) {
                horariosConfig = turmas;
                setCache('cache_turmas', horariosConfig, CACHE_CONFIG.TTL_TURMAS);
                console.log("✅ Turmas carregadas:", horariosConfig.length);
            }
        }
        return horariosConfig;
    } catch (erro) {
        console.error("❌ Erro ao carregar turmas:", erro);
        const cached = getCache('cache_turmas');
        if (cached) {
            horariosConfig = cached;
            return horariosConfig;
        }
        return horariosConfig;
    }
}

async function salvarTurmas() {
    try {
        const { error } = await supabaseClient
            .from('config')
            .update({ 
                valor: JSON.stringify(horariosConfig),
                ultima_atualizacao: new Date().toISOString()
            })
            .eq('chave', 'turmas');
        if (error) throw error;
        
        // Atualiza cache
        setCache('cache_turmas', horariosConfig, CACHE_CONFIG.TTL_TURMAS);
        clearDirty('turmas');
        
        console.log("✅ Turmas salvas:", horariosConfig.length);
        return true;
    } catch (erro) {
        console.error("❌ Erro ao salvar turmas:", erro);
        return false;
    }
}

// ============================================================
// REGRA DE TURNO → PROFESSOR (cadastrada pelo dono, 2026-09-11)
// Grupos de modalidade: só as modalidades listadas aqui entram na regra.
// Turnos não listados pra um grupo (ex: "tarde" e "sabado" em Personal Class)
// ficam de fora — não mexe no que já está atribuído manualmente pra esses casos.
// ============================================================
const REGRA_TURNO_PROFESSOR = {
    "Natação e Hidroginástica": {
        modalidades: ["Natação Adulto", "Natação Baby", "Natação Infantil Nível 1", "Natação Infantil Nível 2", "Natação Infantil Nível 3", "Hidroginástica"],
        turnos: { manha: "KELVISSON", tarde: "ANDRE", noite: "KELVISSON", sabado: "JUNIOR" }
    },
    "Personal Class": {
        modalidades: ["Personal Class"],
        turnos: { manha: "DENIA", noite: "ANA MOURA" }
    }
};

// Aplica a regra de turno em todas as turmas que casarem (modalidade + turno definidos na regra),
// sobrescrevendo o professor atual (inclusive turmas que já tinham alguém definido manualmente).
// ============================================================
// TURNO EFETIVO: no banco real, turmas de sábado têm h.turno = "manha"/
// "tarde" (o horário do dia), e é só o campo `dias` que diz "Sábado".
// Sempre que for AGRUPAR ou decidir professor por turno, usar isso em
// vez de h.turno puro — senão sábado vira "manhã"/"tarde" por engano.
// ============================================================
function turnoEfetivo(h) {
    if (h.dias && h.dias.includes('Sábado')) return 'sabado';
    return h.turno;
}

async function aplicarProfessoresPorTurno() {
    if (!confirm('Isso vai sobrescrever o professor de TODAS as turmas que casarem com a regra de turno (mesmo as que já têm professor definido). Confirma?')) return;

    let alteradas = 0;
    horariosConfig.forEach(h => {
        for (const grupo of Object.values(REGRA_TURNO_PROFESSOR)) {
            if (!grupo.modalidades.includes(h.modalidade)) continue;
            const professorDoTurno = grupo.turnos[turnoEfetivo(h)];
            if (!professorDoTurno) continue; // turno não coberto pela regra pra esse grupo — não mexe
            if (h.professor !== professorDoTurno) {
                h.professor = professorDoTurno;
                alteradas++;
            }
        }
    });

    const ok = await salvarTurmas();
    if (ok) {
        mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Regra de turno aplicada — ${alteradas} turma(s) atualizada(s).`);
    } else {
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> Erro ao salvar. Tente novamente.', 'erro');
    }
    renderizarTudo();
    renderKpiProfessores();
}

// ============================================================
// AUTO-SAVE INTELIGENTE (A CADA 1 HORA)
// ============================================================
let autoSaveTimer = null;

function startAutoSave() {
    if (autoSaveTimer) clearInterval(autoSaveTimer);
    
    autoSaveTimer = setInterval(async () => {
        // Só salva se houver alterações pendentes
        if (hasDirty()) {
            console.log("🔄 Auto-save executando às:", new Date().toLocaleTimeString());
            await salvarTudo();
        } else {
            console.log("⏭️ Auto-save ignorado (sem alterações) às:", new Date().toLocaleTimeString());
        }
    }, CACHE_CONFIG.AUTO_SAVE_INTERVAL);
}

// ============================================================
// CARREGAR DADOS
// ============================================================
async function carregarDados() {
    const statusEl = document.getElementById('googleStatus');
    if (statusEl) statusEl.innerHTML = '<i data-lucide="refresh-cw" class="ic-sm"></i> Sincronizando...';
    document.getElementById('loadingBanner').style.display = 'block';

    try {
        // Carregar em paralelo
        await Promise.all([
            carregarTurmas(false),
            carregarAlunos(false),
            carregarExperimentais(false),
            carregarProfessores(false),
            carregarReposicoes(false),
            carregarModalidades(false)
        ]);
        
        if (statusEl) { 
            statusEl.innerHTML = '<i data-lucide="check" class="ic-sm"></i> Online (Cache)'; 
            statusEl.classList.add('online'); 
        }
    } catch (erro) {
        console.error("Erro ao carregar dados:", erro);
        if (statusEl) statusEl.innerHTML = '<i data-lucide="triangle-alert" class="ic-sm"></i> Modo Local';
    } finally {
        document.getElementById('loadingBanner').style.display = 'none';
        renderizarTudo();
        renderPainelExperimentaisHoje();
        startAutoSave(); // Inicia auto-save após carregar
        configurarRealtime(); // Passa a escutar mudanças em tempo real no Supabase
    }
}

// Função para forçar recarga do servidor
async function recarregarDadosDoServidor() {
    const statusEl = document.getElementById('googleStatus');
    if (statusEl) statusEl.innerHTML = '<i data-lucide="refresh-cw" class="ic-sm"></i> Forçando recarga...';
    document.getElementById('loadingBanner').style.display = 'block';

    try {
        await Promise.all([
            carregarTurmas(true),
            carregarAlunos(true),
            carregarExperimentais(true),
            carregarProfessores(true),
            carregarReposicoes(true),
            carregarModalidades(true)
        ]);
        if (statusEl) { 
            statusEl.innerHTML = '<i data-lucide="check" class="ic-sm"></i> Atualizado!'; 
            statusEl.classList.add('online'); 
        }
        mostrarToast('<i data-lucide="check" class="ic-sm"></i> Dados recarregados do servidor!', 'sucesso');
    } catch (erro) {
        console.error("Erro ao recarregar:", erro);
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> Erro ao recarregar dados!', 'erro');
    } finally {
        document.getElementById('loadingBanner').style.display = 'none';
        renderizarTudo();
        renderPainelExperimentaisHoje();
    }
}

// ============================================================
// FUNÇÕES DO SISTEMA (MANTIDAS IGUAIS)
// ============================================================

function formatarData() {
    const h = new Date();
    return `${String(h.getDate()).padStart(2,'0')}/${String(h.getMonth()+1).padStart(2,'0')}`;
}

function formatarDataISO() {
    const h = new Date();
    return `${h.getFullYear()}-${String(h.getMonth()+1).padStart(2,'0')}-${String(h.getDate()).padStart(2,'0')}`;
}

function formatarDataBR(dataISO) {
    if (!dataISO) return '—';
    const partes = dataISO.split('-');
    return `${partes[2]}/${partes[1]}/${partes[0]}`;
}

function horarioParaMinutos(horStr) {
    const p = horStr.split('-')[0].split(':').map(Number);
    return p[0] * 60 + p[1];
}

// ============================================================
// Contagem CORRETA de matriculados por turma: conta cada aluno ativo
// UMA vez por turma, mesmo que a turma se repita em vários dias da
// semana (ex: Segunda/Quarta/Sexta é 1 turma só, não 3).
// Usado tanto nos widgets do topo quanto no KPI por professor —
// fonte única, pra nunca mais desalinhar.
// ============================================================
function contarMatriculadosTurma(horarioId) {
    const diasValores = Object.values(diasMap);
    return alunos.filter(a => {
        if (!alunoContaOcupacao(a)) return false;
        return diasValores.some(campo => Number(a[campo]) === Number(horarioId));
    }).length;
}

function verificarVencimento(dataVenc) {
    if (!dataVenc) return { vencido: false, texto: "Sem data" };
    let dataStr = String(dataVenc);
    if (dataStr.includes('T')) {
        const p = dataStr.split('T')[0].split('-');
        if (p.length === 3) dataStr = `${p[2]}/${p[1]}`;
    }
    const partes = dataStr.split('/');
    if (partes.length !== 2) return { vencido: false, texto: dataStr };
    const hoje = new Date();
    const dataComp = new Date(hoje.getFullYear(), parseInt(partes[1])-1, parseInt(partes[0]));
    const diff = Math.ceil((dataComp - hoje) / (1000 * 60 * 60 * 24));
    if (diff < 0) return { vencido: true, texto: `<i data-lucide="triangle-alert" class="ic-sm"></i> Vencido` };
    if (diff === 0) return { vencido: true, texto: `<i data-lucide="triangle-alert" class="ic-sm"></i> Vence hoje` };
    return { vencido: false, texto: `<i data-lucide="circle" class="ic-sm"></i> ${partes[0]}/${partes[1]}` };
}

function limparData(dataVenc) {
    let dateClean = dataVenc || '—';
    if (String(dateClean).includes('T')) {
        const p = String(dateClean).split('T')[0].split('-');
        if (p.length === 3) dateClean = `${p[2]}/${p[1]}`;
    }
    return dateClean;
}

function badgeStatus(status) {
    if (status === 'PAUSADO') return `<span style="background:#FEF3C7;color:#006FA6;padding:2px 8px;border-radius:12px;font-size:0.75rem;font-weight:bold;"><i data-lucide="pause" class="ic-sm"></i> PAUSADO</span>`;
    if (status === 'TRANCADO') return `<span style="background:#FDE2E4;color:#ED1C35;padding:2px 8px;border-radius:12px;font-size:0.75rem;font-weight:bold;"><i data-lucide="lock" class="ic-sm"></i> TRANCADO</span>`;
    return `<span style="background:#DCFCE7;color:#15803D;padding:2px 8px;border-radius:12px;font-size:0.75rem;font-weight:bold;"><i data-lucide="circle" class="ic-sm"></i> ATIVO</span>`;
}

function alunoContaOcupacao(a) {
    return a.status !== 'PAUSADO' && a.status !== 'TRANCADO';
}

// ============================================================
// CONTAGEM DE ALUNOS
// ============================================================
function contarAlunosUnicos() {
    const ativos = alunos.filter(a => a.status !== 'TRANCADO' && a.status !== 'PAUSADO');
    return ativos.length;
}

// Ocupação correta por turno, reaproveitada pelos widgets e pelo relatório exportado.
function calcularOcupacaoPorTurno() {
    const porTurno = { manha: { cap: 0, mat: 0 }, tarde: { cap: 0, mat: 0 }, noite: { cap: 0, mat: 0 }, sabado: { cap: 0, mat: 0 } };
    let capTotal = 0, matriculadosTotal = 0;
    horariosConfig.forEach(h => {
        const mat = contarMatriculadosTurma(h.id);
        capTotal += h.capacidade;
        matriculadosTotal += mat;
        const turno = turnoEfetivo(h);
        if (porTurno[turno]) {
            porTurno[turno].cap += h.capacidade;
            porTurno[turno].mat += mat;
        }
    });
    return { porTurno, capTotal, matriculadosTotal };
}

function atualizarWidgets() {
    const totalAlunos = contarAlunosUnicos();
    let vencidos = 0, emDia = 0;
    alunos.forEach(a => {
        if (a.status === 'TRANCADO' || a.status === 'PAUSADO') return;
        if (verificarVencimento(a.vencimento).vencido) vencidos++;
        else emDia++;
    });

    const { porTurno, capTotal, matriculadosTotal } = calcularOcupacaoPorTurno();
    const vagasLivres = Math.max(capTotal - matriculadosTotal, 0);
    const pctOcupacao = capTotal > 0 ? Math.round((matriculadosTotal / capTotal) * 100) : 0;

    const widget = document.getElementById('macroStatsWidget');
    if (widget) {
        widget.innerHTML = `
            <div class="widget aluno-counter"><div class="val">${capTotal}</div><div class="lbl"><i data-lucide="layout-grid" class="ic-sm"></i> Capacidade Total</div><div class="sub">Vagas em todas as turmas</div></div>
            <div class="widget"><div class="val">${matriculadosTotal}</div><div class="lbl"><i data-lucide="users" class="ic-sm"></i> Matriculados</div><div class="sub">Ocupando vaga em turma</div></div>
            <div class="widget"><div class="val" style="color:#16A34A;">${vagasLivres}</div><div class="lbl"><i data-lucide="door-open" class="ic-sm"></i> Vagas Livres</div><div class="sub">Disponíveis pra matrícula</div></div>
            <div class="widget"><div class="val">${pctOcupacao}%</div><div class="lbl"><i data-lucide="bar-chart-3" class="ic-sm"></i> % Preenchida</div><div class="progress-mini"><div class="progress-mini-fill" style="width:${Math.min(pctOcupacao,100)}%"></div></div></div>
            <div class="widget"><div class="val">${totalAlunos}</div><div class="lbl"><i data-lucide="target" class="ic-sm"></i> Total Alunos</div><div class="sub">Alunos únicos ativos</div></div>
            <div class="widget vencidos-border"><div class="val" style="color:#ED1C35;">${vencidos}</div><div class="lbl"><i data-lucide="triangle-alert" class="ic-sm"></i> Vencidos</div><div class="sub">Planos Atrasados</div></div>
            <div class="widget emdia-border"><div class="val" style="color:#16A34A;">${emDia}</div><div class="lbl"><i data-lucide="check" class="ic-sm"></i> Em Dia</div><div class="sub">Planos Ativos</div></div>
        `;
    }

    // Segunda linha, menor: ocupação por turno (mesma contagem correta, agrupada)
    const widgetTurno = document.getElementById('turnoStatsWidget');
    if (widgetTurno) {
        const linhas = [
            ['manha', 'sunrise', 'Manhã'],
            ['tarde', 'sun', 'Tarde'],
            ['noite', 'moon', 'Noite'],
            ['sabado', 'calendar', 'Sábado'],
        ];
        widgetTurno.innerHTML = linhas.map(([chave, icone, label]) => {
            const t = porTurno[chave];
            const pct = t.cap > 0 ? Math.round((t.mat / t.cap) * 100) : 0;
            return `
                <div class="turno-mini-card">
                    <div class="turno-mini-label"><i data-lucide="${icone}" class="ic-sm"></i> ${label}</div>
                    <div class="turno-mini-val">${t.mat}<span>/${t.cap}</span></div>
                    <div class="progress-mini"><div class="progress-mini-fill" style="width:${Math.min(pct,100)}%"></div></div>
                </div>
            `;
        }).join('');
    }
}

// ============================================================
// KPI POR PROFESSOR
// ============================================================
function renderKpiProfessores() {
    const container = document.getElementById('kpiProfessoresContainer');
    if (!container) return;

    const porProfessor = {};

    horariosConfig.forEach(h => {
        const prof = (h.professor && h.professor.trim()) ? h.professor.trim() : '— Sem professor —';
        if (!porProfessor[prof]) porProfessor[prof] = { turmas: 0, capacidade: 0, matriculas: 0 };
        porProfessor[prof].turmas++;
        porProfessor[prof].capacidade += h.capacidade;
        porProfessor[prof].matriculas += contarMatriculadosTurma(h.id);
    });

    // Sem professor por último, o resto ordenado por maior capacidade
    const entradas = Object.entries(porProfessor).sort((a, b) => {
        if (a[0] === '— Sem professor —') return 1;
        if (b[0] === '— Sem professor —') return -1;
        return b[1].capacidade - a[1].capacidade;
    });

    container.innerHTML = entradas.map(([nome, d]) => {
        const pct = d.capacidade > 0 ? Math.round((d.matriculas / d.capacidade) * 100) : 0;
        const livres = Math.max(d.capacidade - d.matriculas, 0);
        const semProfessor = nome === '— Sem professor —';
        return `
            <div class="kpi-professor-card${semProfessor ? ' sem-professor' : ''}">
                <div class="kpi-professor-nome"><i data-lucide="${semProfessor ? 'circle-alert' : 'user-round'}" class="ic-sm"></i> ${nome}</div>
                <div class="kpi-professor-stats">
                    <div><span class="kpi-professor-val">${d.turmas}</span><span class="kpi-professor-lbl">turmas</span></div>
                    <div><span class="kpi-professor-val">${d.matriculas}</span><span class="kpi-professor-lbl">matriculados</span></div>
                    <div><span class="kpi-professor-val">${livres}</span><span class="kpi-professor-lbl">vagas livres</span></div>
                    <div><span class="kpi-professor-val">${pct}%</span><span class="kpi-professor-lbl">ocupação</span></div>
                </div>
                <div class="progress-mini"><div class="progress-mini-fill" style="width:${Math.min(pct, 100)}%"></div></div>
            </div>
        `;
    }).join('');

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

// ============================================================
// EFEITO VISUAL: sombra na busca quando ela gruda no topo ao rolar
// ============================================================
function initStickySearchObserver() {
    const sentinel = document.getElementById('stickySentinel');
    const alvo = document.getElementById('filterRowSticky');
    if (!sentinel || !alvo || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
        alvo.classList.toggle('is-stuck', !entry.isIntersecting);
    }, { threshold: 0, rootMargin: '-75px 0px 0px 0px' });
    observer.observe(sentinel);
}
document.addEventListener('DOMContentLoaded', initStickySearchObserver);

function mostrarToast(msg, tipo = 'sucesso') {
    let t = document.getElementById('toastGlobal');
    if (!t) { t = document.createElement('div'); t.id = 'toastGlobal'; t.className = 'toast'; document.body.appendChild(t); }
    t.innerHTML = msg;
    t.className = `toast ${tipo === 'erro' ? 'erro' : ''}`;
    setTimeout(() => t.classList.add('show'), 10);
    setTimeout(() => t.classList.remove('show'), 3000);
    if (typeof lucide !== 'undefined') lucide.createIcons();
}

// ============================================================
// FUNÇÃO PARA ATUALIZAR DROPDOWNS
// ============================================================
function atualizarDropdownsModalidade() {
    const selects = document.querySelectorAll('.modalidade-select');
    selects.forEach(select => {
        const valorAtual = select.value;
        select.innerHTML = modalidadesDisponiveis.map(m => `<option value="${m}" ${valorAtual === m ? 'selected' : ''}>${m}</option>`).join('');
    });
}

// ============================================================
// RENDERIZAÇÃO DOS CARDS (MANTIDA IGUAL)
// ============================================================
function renderizarTudo() {
    const grid = document.getElementById('cardsGrid');
    if (!grid) return;
    atualizarWidgets();
    renderKpiProfessores();

    const query = document.getElementById('searchBar')?.value.toLowerCase() || '';
    const diasFiltro = activeFilters.dias;

    let filtrados = horariosConfig.filter(h => {
        const matchTurno = activeFilters.turno === 'TODOS' || turnoEfetivo(h) === activeFilters.turno;
        const matchMod = activeFilters.modalidade === 'TODAS' || h.modalidade === activeFilters.modalidade;
        let matchDia = true;
        if (diasFiltro.length > 0) matchDia = diasFiltro.some(d => h.dias.includes(d));
        const diasRef = diasFiltro.length > 0 ? diasFiltro : null;
        const qtd = diasRef ? getOcupacaoHorarioDia(h.id, diasRef) : getOcupacaoHorarioDia(h.id, null);
        let matchOcup = true;
        if (activeFilters.ocupacao === 'COM_ALUNOS') matchOcup = qtd > 0;
        else if (activeFilters.ocupacao === 'VAZIAS') matchOcup = qtd === 0;
        else if (activeFilters.ocupacao === 'LOTADAS') matchOcup = qtd >= h.capacidade;
        else if (activeFilters.ocupacao === 'COM_VAGAS') matchOcup = qtd < h.capacidade;
        else if (activeFilters.ocupacao === 'VENCIDOS') matchOcup = getAlunosPorHorarioDia(h.id, diasRef).some(a => verificarVencimento(a.vencimento).vencido);
        else if (activeFilters.ocupacao === 'COM_EXPERIMENTAIS') matchOcup = experimentais.some(e => e.horario_id === h.id && e.status === 'agendado');
        return matchTurno && matchMod && matchDia && matchOcup;
    });

    if (query) {
        filtrados = filtrados.filter(h => {
            const matchHor = h.horario.includes(query) || h.modalidade.toLowerCase().includes(query);
            const matchAl = getAlunosPorHorarioDia(h.id, null).some(a =>
                String(a.nome).toLowerCase().includes(query) ||
                String(a.codigo || '').includes(query) ||
                String(a.telefone || '').toLowerCase().includes(query)
            );
            return matchHor || matchAl;
        });
    }

    if (diasFiltro.length > 0) {
        filtrados.sort((a, b) => horarioParaMinutos(a.horario) - horarioParaMinutos(b.horario));
        const hojeStr = diasPtBr[new Date().getDay()];
        const isDiaHoje = diasFiltro.length === 1 && diasFiltro[0] === hojeStr;
        if (isDiaHoje) {
            const agora = new Date();
            const minAtuais = agora.getHours() * 60 + agora.getMinutes();
            filtrados = filtrados.filter(h => {
                const partesFim = h.horario.split('-')[1]?.split(':').map(Number);
                const minFim = partesFim ? partesFim[0] * 60 + partesFim[1] : 9999;
                return minAtuais <= minFim;
            });
        }
    }

    if (filtrados.length === 0) {
        grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:40px;color:#9CA3AF;font-weight:600;"><i data-lucide="search" class="ic-sm"></i> Nenhum horário atende aos filtros.</div>';
        return;
    }

    const agora = new Date();
    const minAtuais = agora.getHours() * 60 + agora.getMinutes();
    const hojeStr = diasPtBr[agora.getDay()];

    grid.innerHTML = filtrados.map(h => {
        const diasRef = diasFiltro.length > 0 ? diasFiltro : null;
        const qtd = diasRef ? getOcupacaoHorarioDia(h.id, diasRef) : getOcupacaoHorarioDia(h.id, null);
        const pct = Math.min((qtd / h.capacidade) * 100, 100);
        const corBarra = pct >= 100 ? '#ED1C35' : (pct >= 75 ? '#F97316' : (pct >= 50 ? '#EAB308' : '#22C55E'));
        const expQtd = experimentais.filter(e => e.horario_id === h.id && e.status === 'agendado').length;
        const repHoje = reposicoes.filter(r => r.horario_id === h.id && r.data === hojeStr);

        let cardStyle = `border-top: 4px solid ${corBarra};`;
        let badgeTempo = '';
        const isDiaHoje = diasFiltro.length === 1 && diasFiltro[0] === hojeStr;
        if (isDiaHoje || (diasFiltro.length === 0 && h.dias.includes(hojeStr))) {
            const minInicio = horarioParaMinutos(h.horario);
            const partesFim = h.horario.split('-')[1]?.split(':').map(Number);
            const minFim = partesFim ? partesFim[0] * 60 + partesFim[1] : minInicio + 45;
            const diff = minInicio - minAtuais;

            if (minAtuais >= minInicio && minAtuais <= minFim) {
                cardStyle = `border-top: 4px solid #F59E0B; opacity: 1;`;
                badgeTempo = `<span style="background:#F59E0B;color:white;padding:2px 8px;border-radius:12px;font-size:0.72rem;font-weight:bold;margin-left:6px;"><i data-lucide="rocket" class="ic-sm"></i> EM ANDAMENTO</span>`;
            } else if (diff > 0 && diff <= 120) {
                cardStyle = `border-top: 4px solid #006FA6; opacity: 1;`;
                badgeTempo = `<span style="background:#006FA6;color:white;padding:2px 8px;border-radius:12px;font-size:0.72rem;font-weight:bold;margin-left:6px;"><i data-lucide="clock" class="ic-sm"></i> PRÓX. 2H</span>`;
            }
        }

        const diasExibir = diasFiltro.length > 0 ? h.dias.filter(d => diasFiltro.includes(d)) : h.dias;

        return `
            <div class="card" onclick="abrirModalHorario(${h.id})" style="${cardStyle}">
                <div class="card-header">
                    <h3><span>${h.modalidade}</span><span class="horario">${h.horario}</span>${badgeTempo}</h3>
                    <div style="display:flex;justify-content:space-between;align-items:center;">
                        <div class="dias"><i data-lucide="calendar" class="ic-sm"></i> ${diasExibir.join(' • ')}</div>
                        <button onclick="event.stopPropagation(); abrirEdicaoTurma(${h.id})" style="background:none;border:1px solid #E2E8F0;border-radius:6px;padding:3px 8px;font-size:0.75rem;cursor:pointer;"><i data-lucide="pencil" class="ic-sm"></i> Editar Turma</button>
                    </div>
                </div>
                ${h.professor ? `<div style="font-size:0.78rem;color:#4B5563;margin-top:2px;"><i data-lucide="user-round" class="ic-sm"></i> ${h.professor}</div>` : ''}
                <div style="display:flex;justify-content:space-between;align-items:center;margin-top:12px;font-size:0.9rem;font-weight:700;color:#374151;">
                    <span><i data-lucide="users" class="ic-sm"></i> Alunos: ${qtd}/${h.capacidade}</span>
                    <div style="display:flex;gap:4px;">
                        ${expQtd > 0 ? `<span style="background:#006FA6;color:white;padding:2px 6px;border-radius:4px;font-size:0.75rem;"><i data-lucide="flask-conical" class="ic-sm"></i> ${expQtd} exp</span>` : ''}
                        ${repHoje.length > 0 ? `<span title="${repHoje.map(r=>r.alunoNome).join(', ')}" style="background:#374151;color:white;padding:2px 6px;border-radius:4px;font-size:0.75rem;"><i data-lucide="refresh-cw" class="ic-sm"></i> ${repHoje.length} rep</span>` : ''}
                    </div>
                </div>
                <div class="progress-bar"><div class="progress-fill" style="width:${pct}%;background:${corBarra};"></div></div>
            </div>
        `;
    }).join('');
}

// ============================================================
// OCUPAÇÃO (MANTIDA IGUAL)
// ============================================================
function getAlunosPorHorarioDia(horarioId, diaFiltro) {
    const horario = horariosConfig.find(h => h.id == horarioId);
    if (!horario) return [];

    return alunos.filter(aluno => {
        if (diaFiltro && diaFiltro !== 'TODOS' && diaFiltro.length > 0) {
            const diasAtivos = Array.isArray(diaFiltro) ? diaFiltro : [diaFiltro];
            return diasAtivos.some(dia => {
                if (!horario.dias.includes(dia)) return false;
                const campo = diasMap[dia];
                return Number(aluno[campo]) === Number(horarioId);
            });
        } else {
            for (const dia of horario.dias) {
                const campo = diasMap[dia];
                if (Number(aluno[campo]) === Number(horarioId)) {
                    return true;
                }
            }
            return false;
        }
    });
}

function getOcupacaoHorarioDia(horarioId, diaFiltro) {
    const alunosCount = getAlunosPorHorarioDia(horarioId, diaFiltro).filter(alunoContaOcupacao).length;
    const hojeStr = formatarDataISO();
    let expCount = 0;
    if (diaFiltro && diaFiltro.length > 0) {
        const diasFiltroArray = Array.isArray(diaFiltro) ? diaFiltro : [diaFiltro];
        expCount = experimentais.filter(e => {
            if (e.horario_id !== horarioId) return false;
            if (e.status !== 'agendado') return false;
            if (e.dataAgendada && e.dataAgendada !== hojeStr) return false;
            return diasFiltroArray.includes(e.dia);
        }).length;
    } else {
        expCount = experimentais.filter(e => {
            if (e.horario_id !== horarioId) return false;
            if (e.status !== 'agendado') return false;
            if (e.dataAgendada && e.dataAgendada !== hojeStr) return false;
            return true;
        }).length;
    }
    // Reposições contam na ocupação apenas no dia em que estão marcadas (data específica, não recorrente)
    const repCount = (reposicoes || []).filter(r => r.horario_id === horarioId && r.data === hojeStr).length;
    return alunosCount + expCount + repCount;
}

function gerarCardsDisponibilidade(horario, diasFiltro) {
    const diasRef = diasFiltro && diasFiltro.length > 0 ? diasFiltro : horario.dias;
    const cards = diasRef.map(dia => {
        const ocupacao = getOcupacaoHorarioDia(horario.id, [dia]);
        const capacidade = horario.capacidade;
        const pct = (ocupacao / capacidade) * 100;
        let cor = '#16A34A', bg = '#DCFCE7';
        if (pct >= 100) { cor = '#ED1C35'; bg = '#FDE2E4'; }
        else if (pct >= 70) { cor = '#F59E0B'; bg = '#FEF3C7'; }
        const diaAbrev = dia.substring(0,3).toUpperCase();
        return `<span style="background:${bg};color:${cor};padding:6px 12px;border-radius:8px;font-size:0.8rem;font-weight:bold;">${diaAbrev}: ${ocupacao}/${capacidade}</span>`;
    }).join('');
    return `<div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0;padding:10px;background:#FFFFFF;border-radius:12px;">${cards}</div>`;
}

// ============================================================
// FILTROS (MANTIDOS IGUAIS)
// ============================================================
function filtrarTurnoHub(t, b) { activeFilters.turno = t; b.parentElement.querySelectorAll('button').forEach(x => x.classList.remove('active')); b.classList.add('active'); renderizarTudo(); }
function filtrarModalidadeHub(m, b) { activeFilters.modalidade = m; b.parentElement.querySelectorAll('button').forEach(x => x.classList.remove('active')); b.classList.add('active'); renderizarTudo(); }
function filtrarOcupacaoHub(o, b) { activeFilters.ocupacao = o; b.parentElement.querySelectorAll('button').forEach(x => x.classList.remove('active')); b.classList.add('active'); renderizarTudo(); }

function filtrarDiaHub(dia, btn) {
    if (dia === 'TODOS') {
        activeFilters.dias = [];
        btn.parentElement.querySelectorAll('button').forEach(x => x.classList.remove('active'));
        btn.classList.add('active');
    } else if (dia === 'HOJE') {
        const hojeIdx = new Date().getDay();
        const hojeStr = diasPtBr[hojeIdx];
        activeFilters.dias = (hojeStr !== 'Domingo') ? [hojeStr] : [];
        btn.parentElement.querySelectorAll('button').forEach(x => x.classList.remove('active'));
        btn.classList.add('active');
    } else {
        btn.parentElement.querySelector('button:first-child').classList.remove('active');
        btn.parentElement.querySelectorAll('button').forEach(x => {
            if (x.getAttribute('onclick') && x.getAttribute('onclick').includes('HOJE')) x.classList.remove('active');
        });
        if (btn.classList.contains('active')) {
            btn.classList.remove('active');
            activeFilters.dias = activeFilters.dias.filter(d => d !== dia);
        } else {
            btn.classList.add('active');
            activeFilters.dias.push(dia);
        }
        if (activeFilters.dias.length === 0) {
            btn.parentElement.querySelector('button:first-child').classList.add('active');
        }
    }
    renderizarTudo();
}

// ============================================================
// EDIÇÃO DE TURMA (MANTIDA IGUAL)
// ============================================================
function abrirEdicaoTurma(hId) {
    const h = horariosConfig.find(x => x.id === hId);
    if (!h) return;
    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    titulo.innerHTML = `<i data-lucide="pencil" class="ic-sm"></i> Editar Turma: ${h.modalidade}`;
    const diasSemana = ['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
    const diasCheckboxHtml = diasSemana.map(dia => `
        <label style="display:inline-flex;align-items:center;gap:6px;margin-right:10px;margin-bottom:8px;background:#F7FAFC;padding:6px 14px;border-radius:8px;cursor:pointer;">
            <input type="checkbox" value="${dia}" ${h.dias.includes(dia) ? 'checked' : ''}> ${dia}
        </label>
    `).join('');
    corpo.innerHTML = `
        <div style="max-width:550px;margin:0 auto;">
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;"><i data-lucide="waves" class="ic-sm"></i> Modalidade:</label>
                <select id="editTurmaModalidade" class="form-select-field modalidade-select" style="width:100%;padding:10px;">
                    ${modalidadesDisponiveis.map(m => `<option value="${m}" ${h.modalidade === m ? 'selected' : ''}>${m}</option>`).join('')}
                </select>
            </div>
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;"><i data-lucide="clock" class="ic-sm"></i> HORÁRIO:</label>
                <input type="text" id="editTurmaHorario" class="search-input-field" value="${h.horario}" style="width:100%;padding:10px;font-size:1rem;" placeholder="08:00-09:00">
                <small style="color:#4B5563;">Formato: HH:MM-HH:MM</small>
            </div>
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:8px;"><i data-lucide="calendar" class="ic-sm"></i> Dias da Semana:</label>
                <div style="display:flex;flex-wrap:wrap;gap:6px;">${diasCheckboxHtml}</div>
            </div>
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;"><i data-lucide="users" class="ic-sm"></i> Capacidade (vagas):</label>
                <input type="number" id="editTurmaCapacidade" class="search-input-field" value="${h.capacidade}" min="1" max="100" style="width:100%;padding:10px;">
            </div>
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;"><i data-lucide="user-round" class="ic-sm"></i> Professor responsável:</label>
                <select id="editTurmaProfessor" class="form-select-field professor-select-field" onchange="onProfessorSelectChange(this)" style="width:100%;padding:10px;">
                    ${renderOpcoesProfessor(h.professor || '')}
                </select>
            </div>
            <div style="margin-bottom:20px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;"><i data-lucide="moon" class="ic-sm"></i> Turno:</label>
                <select id="editTurmaTurno" class="form-select-field" style="width:100%;padding:10px;">
                    <option value="manha" ${h.turno === 'manha' ? 'selected' : ''}><i data-lucide="sunrise" class="ic-sm"></i> Manhã</option>
                    <option value="tarde" ${h.turno === 'tarde' ? 'selected' : ''}><i data-lucide="sun" class="ic-sm"></i> Tarde</option>
                    <option value="noite" ${h.turno === 'noite' ? 'selected' : ''}><i data-lucide="moon" class="ic-sm"></i> Noite</option>
                    <option value="sabado" ${h.turno === 'sabado' ? 'selected' : ''}><i data-lucide="calendar" class="ic-sm"></i> Sábado</option>
                </select>
            </div>
            <div style="margin-bottom:20px;padding:12px;background:#f7f3ea;border-radius:8px;color:#006FA6;font-size:0.85rem;border-left:3px solid #F59E0B;">
                <i data-lucide="triangle-alert" class="ic-sm"></i> <strong>Atenção:</strong> Alterar horário ou dias pode afetar a matrícula dos alunos!
            </div>
            <div class="form-actions-row" style="display:flex;gap:10px;justify-content:space-between;flex-wrap:wrap;">
                <button onclick="excluirTurmaPermanente(${h.id})" style="background:#FDE2E4;color:#ED1C35;border:none;padding:10px 20px;border-radius:8px;cursor:pointer;font-weight:bold;"><i data-lucide="trash-2" class="ic-sm"></i> Excluir Turma</button>
                <div style="display:flex;gap:8px;">
                    <button class="btn-save-modal" onclick="salvarEdicaoCompletaTurma(${h.id})" style="background:#006FA6;color:white;padding:10px 24px;border-radius:8px;border:none;cursor:pointer;font-weight:bold;"><i data-lucide="save" class="ic-sm"></i> Salvar</button>
                    <button class="btn-discard-modal" onclick="fecharSuperModal()" style="background:#E2E8F0;border:none;padding:10px 20px;border-radius:8px;cursor:pointer;">Cancelar</button>
                </div>
            </div>
        </div>
    `;
    modal.classList.add('active');
}

function salvarEdicaoCompletaTurma(hId) {
    const h = horariosConfig.find(x => x.id === hId);
    if (!h) return;
    const novaModalidade = document.getElementById('editTurmaModalidade').value;
    const novoHorario = document.getElementById('editTurmaHorario').value.trim();
    const novaCapacidade = parseInt(document.getElementById('editTurmaCapacidade').value);
    let novoTurno = document.getElementById('editTurmaTurno').value;
    const novosDias = [];
    document.querySelectorAll('#globalSuperModal input[type="checkbox"]').forEach(cb => {
        if (cb.checked && ['Segunda','Terça','Quarta','Quinta','Sexta','Sábado'].includes(cb.value)) {
            novosDias.push(cb.value);
        }
    });
    if (!novoHorario) { alert('Digite o horário!'); return; }
    if (!novoHorario.match(/^\d{2}:\d{2}-\d{2}:\d{2}$/)) {
        alert('Formato inválido! Use HH:MM-HH:MM');
        return;
    }
    if (novosDias.length === 0) { alert('Selecione pelo menos um dia!'); return; }
    if (!novaCapacidade || novaCapacidade < 1) { alert('Capacidade inválida!'); return; }
    const horaInicio = parseInt(novoHorario.split('-')[0].split(':')[0]);
    if (horaInicio >= 17 && novoTurno !== 'sabado') novoTurno = 'noite';
    else if (horaInicio >= 12 && horaInicio < 17) novoTurno = 'tarde';
    else if (horaInicio >= 6 && horaInicio < 12) novoTurno = 'manha';
    const novoProfessorSel = document.getElementById('editTurmaProfessor').value;
    h.modalidade = novaModalidade;
    h.horario = novoHorario;
    h.dias = novosDias;
    h.capacidade = novaCapacidade;
    h.turno = novoTurno;
    h.professor = (novoProfessorSel && novoProfessorSel !== '__novo__') ? novoProfessorSel : (h.professor || '');
    salvarTurmas();
    renderizarTudo();
    fecharSuperModal();
    mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Turma "${novaModalidade}" (${novoHorario}) atualizada!`);
}

function excluirTurmaPermanente(hId) {
    const turma = horariosConfig.find(h => h.id === hId);
    if (!turma) return;
    const alunosMatriculados = alunos.filter(a => {
        return turma.dias.some(dia => Number(a[diasMap[dia]]) === Number(hId));
    });
    let msg = `EXCLUIR TURMA PERMANENTEMENTE?\n\n${turma.modalidade}\n${turma.horario}\nDias: ${turma.dias.join(', ')}\n\n`;
    if (alunosMatriculados.length > 0) {
        msg += `ATENÇÃO: ${alunosMatriculados.length} aluno(s) estão matriculados!\n\n`;
    }
    msg += `Digite "SIM" para confirmar.`;
    const confirmText = prompt(msg);
    if (confirmText !== "SIM") { alert("Cancelado!"); return; }
    alunos.forEach(a => {
        turma.dias.forEach(dia => {
            const campo = diasMap[dia];
            if (Number(a[campo]) === Number(hId)) a[campo] = '';
        });
        salvarAluno(a);
    });
    const index = horariosConfig.findIndex(h => h.id === hId);
    if (index !== -1) horariosConfig.splice(index, 1);
    salvarTurmas();
    renderizarTudo();
    fecharSuperModal();
    mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Turma "${turma.modalidade}" excluída!`);
}

// ============================================================
// CRIAR NOVA TURMA (MANTIDA IGUAL)
// ============================================================
function abrirCriarTurma() {
    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    titulo.innerHTML = '<i data-lucide="plus" class="ic-sm"></i> Criar Nova Turma';
    corpo.innerHTML = `
        <div style="max-width:500px;margin:0 auto;">
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;">Modalidade:</label>
                <select id="novaModalidade" class="form-select-field modalidade-select" style="width:100%;">
                    ${modalidadesDisponiveis.map(m => `<option value="${m}">${m}</option>`).join('')}
                </select>
                <button onclick="abrirCriarModalidade()" style="margin-top:5px;background:#E0F4FC;border:none;padding:5px 10px;border-radius:6px;cursor:pointer;font-size:0.75rem;"><i data-lucide="plus" class="ic-sm"></i> Criar nova modalidade</button>
            </div>
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;">Horário (ex: 08:00-09:00):</label>
                <input type="text" id="novoHorario" class="search-input-field" placeholder="08:00-09:00" style="width:100%;">
            </div>
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;">Dias da Semana:</label>
                <div class="dias-checkbox-group">
                    <label><input type="checkbox" value="Segunda"> Segunda</label>
                    <label><input type="checkbox" value="Terça"> Terça</label>
                    <label><input type="checkbox" value="Quarta"> Quarta</label>
                    <label><input type="checkbox" value="Quinta"> Quinta</label>
                    <label><input type="checkbox" value="Sexta"> Sexta</label>
                    <label><input type="checkbox" value="Sábado"> Sábado</label>
                </div>
            </div>
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;">Capacidade (vagas):</label>
                <input type="number" id="novaCapacidade" class="search-input-field" value="10" min="1" max="100" style="width:100%;">
            </div>
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;"><i data-lucide="user-round" class="ic-sm"></i> Professor responsável:</label>
                <select id="novoTurmaProfessor" class="form-select-field professor-select-field" onchange="onProfessorSelectChange(this)" style="width:100%;padding:10px;">
                    ${renderOpcoesProfessor('')}
                </select>
            </div>
            <div style="margin-bottom:15px;">
                <label style="font-weight:bold;display:block;margin-bottom:5px;">Turno:</label>
                <select id="novoTurno" class="form-select-field" style="width:100%;">
                    <option value="manha"><i data-lucide="sunrise" class="ic-sm"></i> Manhã (até 11:59)</option>
                    <option value="tarde"><i data-lucide="sun" class="ic-sm"></i> Tarde (12:00 - 16:59)</option>
                    <option value="noite"><i data-lucide="moon" class="ic-sm"></i> Noite (17:00 em diante)</option>
                    <option value="sabado"><i data-lucide="calendar" class="ic-sm"></i> Sábado</option>
                </select>
            </div>
            <div class="form-actions-row" style="margin-top:20px;">
                <button class="btn-save-modal" onclick="salvarNovaTurma()"><i data-lucide="save" class="ic-sm"></i> Criar Turma</button>
                <button class="btn-discard-modal" onclick="fecharSuperModal()">Cancelar</button>
            </div>
        </div>
    `;
    const horarioInput = document.getElementById('novoHorario');
    const turnoSelect = document.getElementById('novoTurno');
    if (horarioInput && turnoSelect) {
        horarioInput.addEventListener('input', function() {
            const hora = parseInt(this.value.split('-')[0]?.split(':')[0] || 0);
            if (hora >= 17) turnoSelect.value = 'noite';
            else if (hora >= 12) turnoSelect.value = 'tarde';
            else if (hora >= 6) turnoSelect.value = 'manha';
        });
    }
    modal.classList.add('active');
}

function salvarNovaTurma() {
    const modalidade = document.getElementById('novaModalidade').value;
    const horario = document.getElementById('novoHorario').value.trim();
    const capacidade = parseInt(document.getElementById('novaCapacidade').value);
    const turno = document.getElementById('novoTurno').value;
    const diasSelecionados = [];
    document.querySelectorAll('.dias-checkbox-group input[type="checkbox"]:checked').forEach(cb => {
        diasSelecionados.push(cb.value);
    });
    if (!horario) { alert('Digite o horário!'); return; }
    if (!horario.match(/^\d{2}:\d{2}-\d{2}:\d{2}$/)) { 
        alert('Formato inválido! Use HH:MM-HH:MM'); 
        return; 
    }
    if (diasSelecionados.length === 0) { alert('Selecione pelo menos um dia!'); return; }
    if (!capacidade || capacidade < 1) { alert('Capacidade inválida!'); return; }
    const professorSel = document.getElementById('novoTurmaProfessor').value;
    const novoId = Math.max(...horariosConfig.map(h => h.id), 0) + 1;
    const novaTurma = {
        id: novoId,
        modalidade: modalidade,
        dias: diasSelecionados,
        horario: horario,
        capacidade: capacidade,
        turno: turno,
        professor: (professorSel && professorSel !== '__novo__') ? professorSel : ''
    };
    horariosConfig.push(novaTurma);
    salvarTurmas();
    renderizarTudo();
    fecharSuperModal();
    mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Turma de ${modalidade} (${horario}) criada!`);
}

// ============================================================
// MODAL DA TURMA (MANTIDA IGUAL)
// ============================================================
function abrirModalHorario(horarioId) {
    const horario = horariosConfig.find(h => h.id === horarioId);
    if (!horario) return;

    const diasFiltro = activeFilters.dias;
    const diasRef = diasFiltro.length > 0 ? diasFiltro : null;
    const alunosMatriculados = getAlunosPorHorarioDia(horarioId, diasRef);
    const listaExp = experimentais.filter(e => e.horario_id === horarioId && e.status === 'agendado');

    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    if (!modal || !corpo || !titulo) return;

    const labelDia = diasFiltro.length > 0 ? `— ${diasFiltro.join(' + ')}` : '';
    titulo.innerHTML = `<i data-lucide="waves" class="ic-sm"></i> <span id="nomeTurmaDisplay">${horario.modalidade}</span> (${horario.horario}) ${labelDia} <button onclick="toggleEditNomeTurma(${horarioId})" style="background:none;border:1px solid #E2E8F0;border-radius:6px;padding:2px 8px;font-size:0.75rem;cursor:pointer;"><i data-lucide="pencil" class="ic-sm"></i></button>`;

    const capOcup = alunosMatriculados.filter(alunoContaOcupacao).length + listaExp.length;
    const cardsDisponibilidade = gerarCardsDisponibilidade(horario, diasRef || horario.dias);

    corpo.innerHTML = `
        <div style="margin-bottom:20px;background:#E0F4FC;padding:15px;border-radius:10px;border-left:5px solid #006FA6;color:#006FA6;font-weight:600;">
            ${diasFiltro.length > 0 ? `<i data-lucide="calendar" class="ic-sm"></i> Exibindo: <strong>${diasFiltro.join(' + ')}</strong> | <i data-lucide="users" class="ic-sm"></i> Ocupação: ${capOcup}/${horario.capacidade}` : `<i data-lucide="calendar" class="ic-sm"></i> Dias: ${horario.dias.join(', ')} | <i data-lucide="users" class="ic-sm"></i> Lotação: ${capOcup}/${horario.capacidade}`}
        </div>
        ${cardsDisponibilidade}
        <div id="centralFormEdicaoContainer" style="display:none;background:#FFFFFF;padding:22px;border-radius:12px;margin-bottom:25px;border:2px dashed #006FA6;"></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:20px;align-items:flex-start;">
            <div style="background:white;border:1px solid #E2E8F0;border-radius:12px;padding:20px;">
                <h3 style="font-size:1.2rem;color:#006FA6;border-bottom:3px solid #006FA6;padding-bottom:8px;margin-bottom:15px;"><i data-lucide="users" class="ic-sm"></i> Alunos (${alunosMatriculados.length})</h3>
                <div style="max-height:450px;overflow-y:auto;">
                    ${alunosMatriculados.map(a => {
                        const fin = verificarVencimento(a.vencimento);
                        const dateClean = limparData(a.vencimento);
                        const statusAtual = a.status || 'ATIVO';
                        const obsHtml = a.observacao ? `<div style="background:#f7f3ea;border:1px solid #FDE68A;border-radius:6px;padding:6px 10px;font-size:0.82rem;color:#78350F;margin-top:5px;"><i data-lucide="file-text" class="ic-sm"></i> ${a.observacao}</div>` : '';
                        const diasDoAluno = horario.dias.filter(dia => Number(a[diasMap[dia]]) === Number(horarioId)).map(d => d.substring(0,3)).join(', ');
                        const botoesExcluir = horario.dias.filter(dia => Number(a[diasMap[dia]]) === Number(horarioId)).map(dia => `<button onclick="excluirAlunoDaTurma(${a.id}, ${horarioId}, '${dia}')" style="background:#FDE2E4;color:#ED1C35;border:none;padding:4px 8px;border-radius:6px;font-size:0.7rem;cursor:pointer;" title="Remover da ${dia}"><i data-lucide="trash-2" class="ic-sm"></i> ${dia.substring(0,3)}</button>`).join('');
                        return `
                            <div style="margin-bottom:10px;border-bottom:1px solid #E2E8F0;padding-bottom:10px;">
                                <div style="display:flex;justify-content:space-between;align-items:flex-start;">
                                    <div><div style="font-size:1rem;font-weight:bold;">#${a.codigo} - ${a.nome} <span style="font-weight:normal;font-size:0.75rem;background:#E0F4FC;border-radius:8px;padding:1px 7px;"><i data-lucide="calendar" class="ic-sm"></i> ${diasDoAluno || '—'}</span></div>
                                    <div style="font-size:0.85rem;"><i data-lucide="phone" class="ic-sm"></i> ${a.telefone} | Venc: ${dateClean}</div>
                                    <div>${badgeStatus(statusAtual)}</div>${obsHtml}</div>
                                    <span class="badge ${fin.vencido ? 'badge-vencido' : 'badge-emdia'}">${fin.texto}</span>
                                </div>
                                <div style="display:flex;gap:6px;justify-content:flex-end;flex-wrap:wrap;margin-top:8px;">
                                    ${botoesExcluir}
                                    <a href="https://wa.me/55${String(a.telefone).replace(/\D/g,'')}" target="_blank" class="btn-whatsapp-speed"><i data-lucide="message-circle" class="ic-sm"></i> WhatsApp</a>
                                    <button onclick="abrirEdicaoCompletaInline(${a.id},${horarioId})" style="background:#E0F4FC;color:#006FA6;border:none;padding:6px 12px;border-radius:6px;font-weight:bold;font-size:0.75rem;cursor:pointer;"><i data-lucide="pencil" class="ic-sm"></i> Editar</button>
                                    <button onclick="abrirModalObs(${a.id},${horarioId})" style="background:#FEF3C7;color:#92400E;border:none;padding:6px 12px;border-radius:6px;font-weight:bold;font-size:0.75rem;cursor:pointer;"><i data-lucide="file-text" class="ic-sm"></i> Obs</button>
                                    <button onclick="alternarStatusAluno(${a.id},${horarioId})" style="background:#F7FAFC;color:#111827;border:none;padding:6px 12px;border-radius:6px;font-weight:bold;font-size:0.75rem;cursor:pointer;"><i data-lucide="refresh-cw" class="ic-sm"></i> Status</button>
                                    <button onclick="excluirAlunoPermanente(${a.id},${horarioId})" style="background:#FDE2E4;color:#ED1C35;border:none;padding:6px 12px;border-radius:6px;font-weight:bold;font-size:0.75rem;cursor:pointer;"><i data-lucide="trash-2" class="ic-sm"></i> Excluir</button>
                                </div>
                            </div>
                        `;
                    }).join('') || '<p style="text-align:center;padding:20px;">Nenhum aluno.</p>'}
                </div>
            </div>
            <div style="background:#f7f3ea;border:1px solid #FDE68A;border-radius:12px;padding:20px;">
                <h3 style="font-size:1.2rem;color:#006FA6;border-bottom:3px solid #006FA6;padding-bottom:8px;margin-bottom:15px;"><i data-lucide="flask-conical" class="ic-sm"></i> Experimentais (${listaExp.length})</h3>
                <div style="max-height:450px;overflow-y:auto;">
                    ${listaExp.map(exp => {
                        const faltas = historicoFaltasExperimentais[exp.telefone] || 0;
                        const alerta = faltas >= 2 ? `<div style="background:#FDE2E4;color:#ED1C35;font-size:0.75rem;padding:4px;border-radius:5px;margin-top:4px;"><i data-lucide="triangle-alert" class="ic-sm"></i> Faltou ${faltas}x antes</div>` : '';
                        return `
                            <div style="background:white;padding:12px;border-radius:10px;border:1px solid #FDE68A;margin-bottom:10px;">
                                <div><strong>${exp.nome}</strong><div style="font-size:0.85rem;"><i data-lucide="phone" class="ic-sm"></i> ${exp.telefone}</div>${alerta}<div style="font-size:0.8rem;color:#006FA6;"><i data-lucide="calendar" class="ic-sm"></i> ${formatarDataBR(exp.dataAgendada)} | ${horariosConfig.find(h=>h.id===exp.horario_id)?.horario || '??'}</div></div>
                                <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:8px;">
                                    <a href="https://wa.me/55${String(exp.telefone).replace(/\D/g,'')}" target="_blank" class="btn-whatsapp-speed"><i data-lucide="message-circle" class="ic-sm"></i> WA</a>
                                    <button onclick="marcarPresencaExp(${exp.id},'compareceu',${horarioId})" style="background:#16A34A;color:white;border:none;padding:6px 12px;border-radius:6px;cursor:pointer;"><i data-lucide="check" class="ic-sm"></i> Veio</button>
                                    <button onclick="marcarPresencaExp(${exp.id},'nao_compareceu',${horarioId})" style="background:#ED1C35;color:white;border:none;padding:6px 12px;border-radius:6px;cursor:pointer;"><i data-lucide="x" class="ic-sm"></i> Faltou</button>
                                    <button onclick="marcarPresencaExp(${exp.id},'desmarcou',${horarioId})" title="Ligou e desmarcou ou vai marcar depois. Não conta como falta." style="background:#F59E0B;color:white;border:none;padding:6px 12px;border-radius:6px;cursor:pointer;"><i data-lucide="calendar-x" class="ic-sm"></i> Desmarcou</button>
                                </div>
                            </div>
                        `;
                    }).join('') || '<p style="text-align:center;padding:20px;">Sem experimentais.</p>'}
                </div>
            </div>
        </div>
    `;
    modal.classList.add('active');
}

function toggleEditNomeTurma(hId) {
    const h = horariosConfig.find(x => x.id === hId);
    if (!h) return;
    const span = document.getElementById('nomeTurmaDisplay');
    if (!span) return;
    if (span.querySelector('input')) {
        const input = span.querySelector('input');
        h.modalidade = input.value.trim() || h.modalidade;
        renderizarTudo();
        abrirModalHorario(hId);
        mostrarToast('<i data-lucide="check" class="ic-sm"></i> Nome da turma atualizado!');
    } else {
        span.innerHTML = `<input type="text" value="${h.modalidade}" style="font-size:0.95rem;padding:4px 8px;border-radius:6px;border:2px solid #006FA6;width:260px;" onkeydown="if(event.key==='Enter')toggleEditNomeTurma(${hId})" autofocus>`;
        span.querySelector('input').focus();
    }
}

// ============================================================
// EXCLUIR ALUNO DA TURMA
// ============================================================
async function excluirAlunoDaTurma(id, horarioId, dia) {
    const aluno = alunos.find(a => Number(a.id) === Number(id));
    if (!aluno) return;
    if (!confirm(`Remover ${aluno.nome} da turma de ${dia}?`)) return;
    const campo = diasMap[dia];
    if (Number(aluno[campo]) === Number(horarioId)) aluno[campo] = '';
    await salvarAluno(aluno);
    renderizarTudo();
    abrirModalHorario(horarioId);
    mostrarToast(`<i data-lucide="check" class="ic-sm"></i> ${aluno.nome} removido da ${dia}`);
}

// ============================================================
// EXCLUIR ALUNO PERMANENTEMENTE
// ============================================================
async function excluirAlunoPermanente(id, hId) {
    const aluno = alunos.find(a => Number(a.id) === Number(id));
    if (!aluno) { mostrarToast('<i data-lucide="x" class="ic-sm"></i> Aluno não encontrado!', 'erro'); return; }
    const confirmado = confirm(`EXCLUIR PERMANENTEMENTE?\n\n#${aluno.codigo} - ${aluno.nome}\n\nEsta ação NÃO pode ser desfeita!`);
    if (!confirmado) return;
    const confirmText = prompt(`Digite "SIM" para confirmar exclusão de ${aluno.nome}:`);
    if (confirmText !== "SIM") { alert("Cancelado!"); return; }
    try {
        await excluirAluno(aluno.id);
        const index = alunos.findIndex(a => Number(a.id) === Number(id));
        if (index !== -1) alunos.splice(index, 1);
        renderizarTudo();
        renderPainelExperimentaisHoje();
        fecharSuperModal();
        mostrarToast(`<i data-lucide="check" class="ic-sm"></i> ${aluno.nome} excluído!`);
    } catch (erro) { mostrarToast(`<i data-lucide="x" class="ic-sm"></i> Erro: ${erro.message}`, 'erro'); }
}

// ============================================================
// OBSERVAÇÕES (MANTIDA IGUAL)
// ============================================================
function abrirModalObs(id, hId) {
    const a = alunos.find(al => Number(al.id) === Number(id));
    if (!a) return;
    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    titulo.innerHTML = `<i data-lucide="file-text" class="ic-sm"></i> Observações — ${a.nome}`;
    corpo.innerHTML = `
        <div style="max-width:500px;"><textarea id="obsTexto" style="width:100%;min-height:120px;padding:12px;border-radius:8px;border:1px solid #E2E8F0;">${a.observacao || ''}</textarea>
        <div class="form-actions-row" style="margin-top:12px;"><button class="btn-save-modal" onclick="salvarObservacao(${id},${hId || 'null'})"><i data-lucide="save" class="ic-sm"></i> Salvar</button><button class="btn-discard-modal" onclick="${hId ? `abrirModalHorario(${hId})` : 'fecharSuperModal()'}"><i data-lucide="arrow-left" class="ic-sm"></i> Voltar</button></div></div>
    `;
    modal.classList.add('active');
}

async function salvarObservacao(id, hId) {
    const a = alunos.find(al => Number(al.id) === Number(id));
    if (!a) return;
    a.observacao = document.getElementById('obsTexto').value.trim();
    await salvarAluno(a);
    if (hId) abrirModalHorario(hId);
    else { fecharSuperModal(); renderStudentTableSuper(); }
}

function alternarStatusAluno(id, hId) {
    const a = alunos.find(al => Number(al.id) === Number(id));
    if (!a) return;
    const ciclo = ['ATIVO', 'PAUSADO', 'TRANCADO'];
    const atual = a.status || 'ATIVO';
    const proximo = ciclo[(ciclo.indexOf(atual) + 1) % ciclo.length];
    a.status = proximo;
    salvarAluno(a);
    renderizarTudo();
    if (hId) abrirModalHorario(hId);
    mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Status → ${proximo}`);
}

// ============================================================
// PAINEL EXPERIMENTAIS DO DIA (MANTIDO IGUAL)
// ============================================================
function filtrarPainelExp(periodo, btnEl) {
    window.painelExpFiltro = periodo;
    document.querySelectorAll('#painelExpFiltros .painel-exp-filtro').forEach(b => b.classList.remove('active'));
    if (btnEl) btnEl.classList.add('active');
    renderPainelExperimentaisHoje();
}

function renderPainelExperimentaisHoje() {
    const painel = document.getElementById('painelExpHoje');
    if (!painel) return;
    const periodo = window.painelExpFiltro || 'hoje';

    const hojeDate = new Date();
    const hojeStr = formatarDataISO();
    const amanhaDate = new Date(hojeDate);
    amanhaDate.setDate(amanhaDate.getDate() + 1);
    const amanhaStr = `${amanhaDate.getFullYear()}-${String(amanhaDate.getMonth()+1).padStart(2,'0')}-${String(amanhaDate.getDate()).padStart(2,'0')}`;
    const semanaAmanha = diasPtBr[amanhaDate.getDay()];
    const semanaHoje = diasPtBr[hojeDate.getDay()];

    let expLista = experimentais.filter(e => {
        if (e.status !== 'agendado') return false;
        const h = horariosConfig.find(hc => hc.id === e.horario_id);

        if (periodo === 'hoje') {
            if (e.dataAgendada && e.dataAgendada !== hojeStr) return false;
            return h && h.dias.includes(semanaHoje);
        }
        if (periodo === 'amanha') {
            if (e.dataAgendada) return e.dataAgendada === amanhaStr;
            return h && h.dias.includes(semanaAmanha);
        }
        // 'todas': qualquer experimental agendada, hoje em diante (as sem data são recorrentes)
        if (e.dataAgendada) return e.dataAgendada >= hojeStr;
        return true;
    });

    expLista.sort((a, b) => {
        const dataA = a.dataAgendada || '';
        const dataB = b.dataAgendada || '';
        if (dataA !== dataB) return dataA.localeCompare(dataB);
        return (horariosConfig.find(h=>h.id===a.horario_id)?.horario || '').localeCompare(horariosConfig.find(h=>h.id===b.horario_id)?.horario || '');
    });

    const header = document.getElementById('painelExpCount');
    if (header) header.textContent = expLista.length;

    const mensagemVazia = periodo === 'hoje' ? 'Sem experimentais hoje!' : periodo === 'amanha' ? 'Sem experimentais amanhã!' : 'Nenhuma aula experimental agendada!';

    painel.innerHTML = expLista.length === 0 ? `<div style="text-align:center;padding:20px;"> ${mensagemVazia}</div>` : expLista.map(exp => {
        const h = horariosConfig.find(hc => hc.id === exp.horario_id);
        const faltas = historicoFaltasExperimentais[exp.telefone] || 0;
        const alerta = faltas >= 2 ? `<div style="background:#FDE2E4;color:#ED1C35;font-size:0.7rem;padding:4px;border-radius:5px;"><i data-lucide="triangle-alert" class="ic-sm"></i> Faltou ${faltas}x antes</div>` : '';
        const dataLinha = periodo !== 'hoje' ? `<div style="font-size:0.75rem;"><i data-lucide="calendar" class="ic-sm"></i> ${exp.dataAgendada ? formatarDataBR(exp.dataAgendada) : (h ? h.dias.join(', ') : '')}</div>` : '';
        return `
            <div style="background:white;border:1px solid #E2E8F0;border-radius:10px;padding:12px;margin-bottom:8px;">
                <div><div style="font-weight:bold;">${exp.nome}</div><div style="font-size:0.8rem;"><i data-lucide="phone" class="ic-sm"></i> ${exp.telefone}</div>${dataLinha}<div style="font-size:0.75rem;"><i data-lucide="clock" class="ic-sm"></i> ${h ? h.horario : '??'}</div>${alerta}</div>
                <div style="display:flex;gap:5px;margin-top:8px;flex-wrap:wrap;">
                    <button onclick="marcarPresencaExpPainel(${exp.id},'compareceu')" style="background:#16A34A;color:white;border:none;padding:5px 9px;border-radius:6px;font-size:0.7rem;cursor:pointer;"><i data-lucide="check" class="ic-sm"></i> Veio</button>
                    <button onclick="marcarPresencaExpPainel(${exp.id},'nao_compareceu')" style="background:#ED1C35;color:white;border:none;padding:5px 9px;border-radius:6px;font-size:0.7rem;cursor:pointer;"><i data-lucide="x" class="ic-sm"></i> Faltou</button>
                    <button onclick="marcarPresencaExpPainel(${exp.id},'desmarcou')" title="Ligou e desmarcou ou vai marcar depois. Não conta como falta." style="background:#F59E0B;color:white;border:none;padding:5px 9px;border-radius:6px;font-size:0.7rem;cursor:pointer;"><i data-lucide="calendar-x" class="ic-sm"></i> Desmarcou</button>
                    <button onclick="abrirEdicaoExperimental(${exp.id})" style="background:#E0F4FC;color:#006FA6;border:none;padding:5px 9px;border-radius:6px;font-size:0.7rem;cursor:pointer;"><i data-lucide="pencil" class="ic-sm"></i> Editar</button>
                    <a href="https://wa.me/55${String(exp.telefone).replace(/\D/g,'')}" target="_blank" style="background:#25d366;color:white;padding:5px 9px;border-radius:6px;font-size:0.7rem;text-decoration:none;"><i data-lucide="message-circle" class="ic-sm"></i> WA</a>
                </div>
            </div>
        `;
    }).join('');
}

function marcarPresencaExpPainel(id, st) {
    const exp = experimentais.find(e => e.id === id);
    if (!exp) return;
    // Desmarcou (ligou e desmarcou, quer remarcar ou vai marcar depois): vai para o histórico, não conta como falta e
    // não recebe mensagem automática da IA.
    if (st === 'desmarcou') {
        salvarHistoricoExperimental({ nome: exp.nome, telefone: exp.telefone, data: exp.dataAgendada || formatarDataISO(), horario_id: exp.horario_id, resultado: 'desmarcou', matriculado: false });
        excluirExperimental(exp.id);
        experimentais = experimentais.filter(e => e.id !== exp.id);
        renderizarTudo();
        renderPainelExperimentaisHoje();
        
        return;
    }
    if (st === 'nao_compareceu' && exp.status !== 'nao_compareceu') {
        historicoFaltasExperimentais[exp.telefone] = (historicoFaltasExperimentais[exp.telefone] || 0) + 1;
        salvarHistoricoExperimental({
            nome: exp.nome,
            telefone: exp.telefone,
            data: exp.dataAgendada || formatarDataISO(),
            horario_id: exp.horario_id,
            resultado: 'nao_compareceu',
            matriculado: false
        });
    }
    exp.status = st;
    if (st === 'compareceu') {
        salvarHistoricoExperimental({
            nome: exp.nome,
            telefone: exp.telefone,
            data: exp.dataAgendada || formatarDataISO(),
            horario_id: exp.horario_id,
            resultado: 'compareceu',
            matriculado: false
        });
        setTimeout(() => {
            if (confirm(`${exp.nome} compareceu. Efetivar matrícula?`)) {
                matricularExperimentalInSuper(exp.id);
            }
        }, 100);
    }
    // Já foi arquivado em historico_experimentais acima — não faz sentido continuar
    // ocupando espaço em experimentais_futuros (que deveria ter só os pendentes).
    excluirExperimental(exp.id);
    experimentais = experimentais.filter(e => e.id !== exp.id);
    renderizarTudo();
    renderPainelExperimentaisHoje();
}

function marcarPresencaExp(id, st, hId) {
    const exp = experimentais.find(e => e.id === id);
    if (!exp) return;
    // Desmarcou (ligou e desmarcou, quer remarcar ou vai marcar depois): vai para o histórico, não conta como falta e
    // não recebe mensagem automática da IA.
    if (st === 'desmarcou') {
        salvarHistoricoExperimental({ nome: exp.nome, telefone: exp.telefone, data: exp.dataAgendada || formatarDataISO(), horario_id: exp.horario_id, resultado: 'desmarcou', matriculado: false });
        excluirExperimental(exp.id);
        experimentais = experimentais.filter(e => e.id !== exp.id);
        renderizarTudo();
        renderPainelExperimentaisHoje();
        abrirModalHorario(hId);
        return;
    }
    if (st === 'nao_compareceu' && exp.status !== 'nao_compareceu') {
        historicoFaltasExperimentais[exp.telefone] = (historicoFaltasExperimentais[exp.telefone] || 0) + 1;
        salvarHistoricoExperimental({
            nome: exp.nome,
            telefone: exp.telefone,
            data: exp.dataAgendada || formatarDataISO(),
            horario_id: exp.horario_id,
            resultado: 'nao_compareceu',
            matriculado: false
        });
    }
    exp.status = st;
    if (st === 'compareceu') {
        salvarHistoricoExperimental({
            nome: exp.nome,
            telefone: exp.telefone,
            data: exp.dataAgendada || formatarDataISO(),
            horario_id: exp.horario_id,
            resultado: 'compareceu',
            matriculado: false
        });
        setTimeout(() => {
            if (confirm(`${exp.nome} compareceu. Efetivar matrícula?`)) {
                matricularExperimentalInSuper(exp.id);
            }
        }, 100);
    }
    excluirExperimental(exp.id);
    experimentais = experimentais.filter(e => e.id !== exp.id);
    renderizarTudo();
    renderPainelExperimentaisHoje();
    abrirModalHorario(hId);
}

// ============================================================
// EDIÇÃO COMPLETA DO ALUNO (MANTIDA IGUAL)
// ============================================================
function abrirEdicaoCompletaInline(id, hId) {
    let aluno = alunos.find(a => a.id == id);
    if (!aluno && !isNaN(id)) {
        aluno = alunos.find(a => a.codigo == parseInt(id));
    }
    if (!aluno) {
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> Aluno não encontrado! ID/Código: ' + id, 'erro');
        return;
    }
    const divId = hId ? 'centralFormEdicaoContainer' : 'superFormEdicaoContainer';
    let div = document.getElementById(divId);
    if (!div) {
        const corpo = document.getElementById('superModalCorpo');
        if (corpo) {
            const newDiv = document.createElement('div');
            newDiv.id = divId;
            newDiv.style.display = 'none';
            newDiv.style.background = '#FFFFFF';
            newDiv.style.padding = '22px';
            newDiv.style.borderRadius = '12px';
            newDiv.style.marginBottom = '25px';
            newDiv.style.border = '2px dashed #006FA6';
            corpo.insertBefore(newDiv, corpo.firstChild);
            div = newDiv;
        }
    }
    if (!div) {
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> Erro ao abrir edição!', 'erro');
        return;
    }
    div.style.display = 'block';
    const diasSemana = ['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
    const selectGradeHtml = diasSemana.map(dia => {
        const campo = diasMap[dia];
        const valorAtual = aluno[campo] || '';
        const opcoesDoDia = horariosConfig.filter(hc => hc.dias.includes(dia));
        return `
            <div style="margin-bottom:10px;">
                <label style="font-size:0.8rem;font-weight:bold;display:block;margin-bottom:3px;">${dia}:</label>
                <select id="editGrade${campo}" class="form-select-field" style="width:100%;padding:8px;border-radius:6px;border:1px solid #E2E8F0;">
                    <option value="">[ Não treina ]</option>
                    ${opcoesDoDia.map(hc => `<option value="${hc.id}" ${valorAtual == hc.id ? 'selected' : ''}>${hc.modalidade} (${hc.horario})</option>`).join('')}
                </select>
            </div>
        `;
    }).join('');
    const statusAtual = aluno.status || 'ATIVO';
    const btnVoltar = hId 
        ? `<button onclick="document.getElementById('${divId}').style.display='none'" class="btn-discard-modal" style="background:#E2E8F0;border:none;padding:8px 16px;border-radius:6px;cursor:pointer;"><i data-lucide="arrow-left" class="ic-sm"></i> Voltar para a Turma</button>`
        : `<button onclick="document.getElementById('${divId}').style.display='none'" class="btn-discard-modal" style="background:#E2E8F0;border:none;padding:8px 16px;border-radius:6px;cursor:pointer;"><i data-lucide="arrow-left" class="ic-sm"></i> Cancelar</button>`;
    div.innerHTML = `
        <h3 style="color:#006FA6;margin-bottom:15px;font-size:1.2rem;font-weight:bold;border-left:4px solid #006FA6;padding-left:8px;"><i data-lucide="pencil" class="ic-sm"></i> Editar Matrícula: #${aluno.codigo} — ${aluno.nome}</h3>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:18px;">
            <div>
                <label style="font-size:0.8rem;font-weight:bold;color:#111827;">Código:</label>
                <input type="number" id="editFullCodigo" class="search-input-field" value="${aluno.codigo}" style="width:100%;padding:8px;border-radius:6px;border:1px solid #E2E8F0;">
            </div>
            <div>
                <label style="font-size:0.8rem;font-weight:bold;color:#111827;">Nome:</label>
                <input type="text" id="editFullN" class="search-input-field" value="${aluno.nome}" style="width:100%;padding:8px;border-radius:6px;border:1px solid #E2E8F0;">
            </div>
            <div>
                <label style="font-size:0.8rem;font-weight:bold;color:#111827;">Telefone:</label>
                <input type="text" id="editFullP" class="search-input-field" value="${aluno.telefone}" style="width:100%;padding:8px;border-radius:6px;border:1px solid #E2E8F0;">
            </div>
            <div>
                <label style="font-size:0.8rem;font-weight:bold;color:#111827;">Vencimento:</label>
                <input type="text" id="editFullV" class="search-input-field" value="${aluno.vencimento || ''}" placeholder="DD/MM" style="width:100%;padding:8px;border-radius:6px;border:1px solid #E2E8F0;">
            </div>
            <div>
                <label style="font-size:0.8rem;font-weight:bold;color:#111827;">Modalidade:</label>
                <select id="editFullMod" class="form-select-field" style="width:100%;padding:8px;border-radius:6px;border:1px solid #E2E8F0;">
                    ${modalidadesDisponiveis.map(m => `<option value="${m}" ${aluno.modalidade === m ? 'selected' : ''}>${m}</option>`).join('')}
                </select>
            </div>
            <div>
                <label style="font-size:0.8rem;font-weight:bold;color:#111827;">Status:</label>
                <select id="editFullStatus" class="form-select-field" style="width:100%;padding:8px;border-radius:6px;border:1px solid #E2E8F0;">
                    <option value="ATIVO" ${statusAtual === 'ATIVO' ? 'selected' : ''}><i data-lucide="circle" class="ic-sm"></i> ATIVO</option>
                    <option value="PAUSADO" ${statusAtual === 'PAUSADO' ? 'selected' : ''}>PAUSADO</option>
                    <option value="TRANCADO" ${statusAtual === 'TRANCADO' ? 'selected' : ''}><i data-lucide="lock" class="ic-sm"></i> TRANCADO</option>
                </select>
            </div>
        </div>
        <div style="background:#EDF2F7;padding:15px;border-radius:8px;margin-bottom:15px;">
            <span style="font-weight:bold;font-size:0.9rem;color:#111827;display:block;margin-bottom:10px;"><i data-lucide="calendar-days" class="ic-sm"></i> Grade Semanal (Turmas que o aluno participa):</span>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;">${selectGradeHtml}</div>
        </div>
        <div style="display:flex;gap:12px;justify-content:flex-end;">
            <button onclick="salvarEdicaoCompleta(${aluno.id},${hId || 'null'})" class="btn-save-modal" style="background:#006FA6;color:white;border:none;padding:10px 22px;border-radius:8px;cursor:pointer;font-weight:bold;"><i data-lucide="save" class="ic-sm"></i> Salvar Alterações</button>
            ${btnVoltar}
        </div>
    `;
    div.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function salvarEdicaoCompleta(id, hId) {
    if (id == null || id === undefined) {
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> ID do aluno inválido!', 'erro');
        return;
    }
    const aluno = alunos.find(a => Number(a.id) === Number(id));
    if (!aluno) {
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> Aluno não encontrado!', 'erro');
        return;
    }
    const novoCodigo = parseInt(document.getElementById('editFullCodigo')?.value);
    const nome = document.getElementById('editFullN')?.value.trim();
    const telefone = document.getElementById('editFullP')?.value.trim();
    const vencimento = document.getElementById('editFullV')?.value.trim();
    const modalidade = document.getElementById('editFullMod')?.value || aluno.modalidade;
    const statusAluno = document.getElementById('editFullStatus')?.value || aluno.status || 'ATIVO';
    if (!nome) { mostrarToast('<i data-lucide="triangle-alert" class="ic-sm"></i> Nome é obrigatório!', 'erro'); return; }
    if (!telefone) { mostrarToast('<i data-lucide="triangle-alert" class="ic-sm"></i> Telefone é obrigatório!', 'erro'); return; }
    if (novoCodigo && novoCodigo !== aluno.codigo) {
        const codigoExistente = alunos.find(a => Number(a.codigo) === Number(novoCodigo) && Number(a.id) !== Number(aluno.id));
        if (codigoExistente) {
            oferecerEditarCodigoEmUso(codigoExistente, novoCodigo);
            return;
        }
        aluno.codigo = novoCodigo;
    }
    aluno.nome = nome;
    aluno.telefone = telefone;
    aluno.vencimento = vencimento;
    aluno.modalidade = modalidade;
    aluno.status = statusAluno;
    ['seg','ter','qua','qui','sex','sab'].forEach(campo => {
        const select = document.getElementById(`editGrade${campo}`);
        if (select) {
            const valor = select.value;
            aluno[campo] = valor ? parseInt(valor) : '';
        }
    });
    try {
        await salvarAluno(aluno);
    } catch (erro) {
        mostrarToast(`<i data-lucide="x" class="ic-sm"></i> Erro ao salvar: ${erro.message}`, 'erro');
        return;
    }
    const divId = hId && hId !== 'null' ? 'centralFormEdicaoContainer' : 'superFormEdicaoContainer';
    const div = document.getElementById(divId);
    if (div) div.style.display = 'none';
    renderizarTudo();
    renderPainelExperimentaisHoje();
    if (hId && hId !== 'null') {
        abrirModalHorario(parseInt(hId));
    } else {
        renderStudentTableSuper();
    }
    mostrarToast(`<i data-lucide="check" class="ic-sm"></i> ${aluno.nome} atualizado com sucesso!`);
}

// ============================================================
// SUPER MODAL (MANTIDA IGUAL)
// ============================================================
function abrirSuperModal(tipo) {
    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    if (!modal) return;
    document.getElementById('fabContainer')?.classList.remove('active');
    modal.classList.add('active');

    if (tipo === 'vencidos') {
        titulo.innerHTML = '<i data-lucide="triangle-alert" class="ic-sm"></i> Alunos Vencidos';
        corpo.innerHTML = `<div style="position:relative;margin-bottom:15px;"><i data-lucide="search" class="ic-sm" style="position:absolute;left:12px;top:50%;transform:translateY(-50%);color:var(--text-muted);pointer-events:none;"></i><input type="text" id="superVencidosSearch" class="search-input-field" style="padding-left:36px;width:100%;" placeholder="Buscar por nome, código ou telefone..." oninput="renderVencidosSuper()"></div><div id="superFormEdicaoContainer" style="display:none;"></div><div class="table-container"><table><thead><tr><th>Código</th><th>Nome</th><th>Telefone</th><th>Vencimento</th><th>Status</th><th>Dias</th><th>Ações</th></tr></thead><tbody id="superVencidosBody"></tbody></table></div>`;
        renderVencidosSuper();
        if (window.lucide) lucide.createIcons();
    } else if (tipo === 'alunos') {
        titulo.innerHTML = '<i data-lucide="users" class="ic-sm"></i> Central de Alunos';
        corpo.innerHTML = `<div style="display:flex;gap:10px;margin-bottom:15px;flex-wrap:wrap;"><button class="filter-chip active" onclick="filtrarListaAlunos('todos', this)"><i data-lucide="clipboard-list" class="ic-sm"></i> Todos</button><button class="filter-chip" onclick="filtrarListaAlunos('pausados', this)"><i data-lucide="pause" class="ic-sm"></i> PAUSADOS</button><button class="filter-chip" onclick="filtrarListaAlunos('trancados', this)"><i data-lucide="lock" class="ic-sm"></i> TRANCADOS</button></div><input type="text" id="superStudentSearch" class="search-input-field" style="margin-bottom:15px;" placeholder="Buscar por nome, código ou telefone..." oninput="renderStudentTableSuper()"><div id="superFormEdicaoContainer" style="display:none;"></div><div class="table-container"><table><thead><tr><th>Código</th><th>Nome</th><th>Telefone</th><th>Vencimento</th><th>Status</th><th>Dias</th><th>Ações</th></tr></thead><tbody id="superStudentTableBody"></tbody></table></div>`;
        window.listaAlunosFiltro = 'todos';
        renderStudentTableSuper();
    } else if (tipo === 'incompletos') {
        titulo.innerHTML = '<i data-lucide="triangle-alert" class="ic-sm"></i> Alunos sem Dias de Treino';
        corpo.innerHTML = `<div class="table-container"><table><thead><tr><th>Nome</th><th>Vincular Turmas</th><th>Ação</th></tr></thead><tbody id="superIncompletosBody"></tbody></table></div>`;
        renderIncompletosSuper();
    } else if (tipo === 'experimentais_futuros') {
        titulo.innerHTML = '<i data-lucide="calendar" class="ic-sm"></i> Aulas Experimentais Futuras';
        corpo.innerHTML = `
            <input type="text" id="buscarExpFuturo" class="search-input-field" style="margin-bottom:15px;" placeholder="Buscar por nome ou telefone..." oninput="renderExperimentaisFuturos()">
            <div class="table-container" style="max-height:500px;overflow-y:auto;">
                <table style="width:100%;">
                    <thead><tr><th>Data</th><th>Horário</th><th>Nome</th><th>Telefone</th><th>Status</th><th>Ações</th></tr></thead>
                    <tbody id="experimentaisFuturosBody"></tbody>
                </table>
            </div>
        `;
        renderExperimentaisFuturos();
    } else if (tipo === 'modalidades') {
        titulo.innerHTML = '<i data-lucide="tag" class="ic-sm"></i> Gerenciar Modalidades';
        corpo.innerHTML = `
            <div style="margin-bottom:20px;">
                <button onclick="abrirCriarModalidade()" style="background:#006FA6;color:white;border:none;padding:10px 20px;border-radius:8px;cursor:pointer;"><i data-lucide="plus" class="ic-sm"></i> Criar Nova Modalidade</button>
            </div>
            <div class="table-container">
                <table style="width:100%;">
                    <thead><tr><th>Modalidades Existentes</th><th>Ações</th></tr></thead>
                    <tbody id="modalidadesListBody"></tbody>
                </table>
            </div>
        `;
        renderModalidadesList();
    } else if (tipo === 'historico_experimentais') {
        abrirHistoricoExperimentais();
    }
}

function fecharSuperModal(e) { if (e && e.target !== e.currentTarget) return; document.getElementById('globalSuperModal').classList.remove('active'); }

// ============================================================
// MODALIDADES (MANTIDA IGUAL)
// ============================================================
function abrirCriarModalidade() {
    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    titulo.innerHTML = '<i data-lucide="plus" class="ic-sm"></i> Criar Nova Modalidade';
    corpo.innerHTML = `
        <div style="max-width:400px;margin:0 auto;">
            <div style="margin-bottom:20px;">
                <label style="font-weight:bold;display:block;margin-bottom:8px;">Nome da Nova Modalidade:</label>
                <input type="text" id="novaModalidadeNome" class="search-input-field" style="width:100%;padding:12px;" placeholder="Ex: Natação Competição, Alongamento, etc.">
            </div>
            <div style="margin-bottom:20px;padding:12px;background:#E0F4FC;border-radius:8px;color:#006FA6;">
                <i data-lucide="lightbulb" class="ic-sm"></i> A nova modalidade aparecerá em todos os lugares (cadastro de alunos, criação de turmas, filtros).
            </div>
            <div class="form-actions-row" style="display:flex;gap:10px;justify-content:flex-end;">
                <button class="btn-save-modal" onclick="salvarNovaModalidade()" style="background:#006FA6;"><i data-lucide="check" class="ic-sm"></i> Criar Modalidade</button>
                <button class="btn-discard-modal" onclick="fecharSuperModal()">Cancelar</button>
            </div>
        </div>
    `;
    modal.classList.add('active');
}

async function salvarNovaModalidade() {
    const novaModalidade = document.getElementById('novaModalidadeNome').value.trim();
    if (!novaModalidade) {
        alert('Digite o nome da nova modalidade!');
        return;
    }
    if (modalidadesDisponiveis.includes(novaModalidade)) {
        alert(`A modalidade "${novaModalidade}" já existe!`);
        return;
    }
    modalidadesDisponiveis.push(novaModalidade);
    modalidadesDisponiveis.sort();
    const ok = await salvarModalidades();
    if (!ok) {
        // desfaz se não conseguiu salvar, pra não ficar inconsistente com o banco
        modalidadesDisponiveis = modalidadesDisponiveis.filter(m => m !== novaModalidade);
        return;
    }
    atualizarDropdownsModalidade();
    fecharSuperModal();
    mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Modalidade "${novaModalidade}" criada com sucesso!`);
}

function renderModalidadesList() {
    const body = document.getElementById('modalidadesListBody');
    if (!body) return;
    body.innerHTML = modalidadesDisponiveis.map(mod => `
        <tr>
            <td style="padding:10px;"><i data-lucide="waves" class="ic-sm"></i> ${mod}</td>
            <td style="padding:10px;display:flex;gap:6px;flex-wrap:wrap;">
                <button onclick="abrirEditarModalidade('${mod}')" style="background:#E0F4FC;color:#006FA6;border:none;padding:5px 12px;border-radius:6px;cursor:pointer;"><i data-lucide="pencil" class="ic-sm"></i> Editar</button>
                <button onclick="excluirModalidade('${mod}')" style="background:#FDE2E4;color:#ED1C35;border:none;padding:5px 12px;border-radius:6px;cursor:pointer;"><i data-lucide="trash-2" class="ic-sm"></i> Excluir</button>
            </td>
        </tr>
    `).join('');
}

async function excluirModalidade(modalidade) {
    if (modalidadesDisponiveis.length <= 1) {
        alert('Não é possível excluir a única modalidade!');
        return;
    }
    if (!confirm(`Excluir a modalidade "${modalidade}"?\n\nIsso pode afetar turmas e alunos que usam esta modalidade.`)) return;
    const index = modalidadesDisponiveis.indexOf(modalidade);
    if (index !== -1) modalidadesDisponiveis.splice(index, 1);
    const ok = await salvarModalidades();
    if (!ok) {
        // desfaz se não conseguiu salvar
        if (index !== -1) modalidadesDisponiveis.splice(index, 0, modalidade);
        return;
    }
    atualizarDropdownsModalidade();
    renderModalidadesList();
    mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Modalidade "${modalidade}" excluída!`);
}

function abrirEditarModalidade(modalidadeAntiga) {
    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    titulo.innerHTML = `<i data-lucide="pencil" class="ic-sm"></i> Editar Modalidade: ${modalidadeAntiga}`;
    corpo.innerHTML = `
        <div style="max-width:400px;margin:0 auto;">
            <div style="margin-bottom:20px;">
                <label style="font-weight:bold;display:block;margin-bottom:8px;">Novo nome da modalidade:</label>
                <input type="text" id="editModalidadeNome" class="search-input-field" style="width:100%;padding:12px;" value="${modalidadeAntiga}">
            </div>
            <div style="margin-bottom:20px;padding:12px;background:#E0F4FC;border-radius:8px;color:#006FA6;">
                <i data-lucide="triangle-alert" class="ic-sm"></i> Atenção: Isso vai atualizar todas as turmas e alunos que usam esta modalidade.
            </div>
            <div class="form-actions-row" style="display:flex;gap:10px;justify-content:flex-end;">
                <button class="btn-save-modal" onclick="salvarEdicaoModalidade('${modalidadeAntiga}')" style="background:#006FA6;"><i data-lucide="save" class="ic-sm"></i> Salvar Alterações</button>
                <button class="btn-discard-modal" onclick="fecharSuperModal(); renderModalidadesList();">Cancelar</button>
            </div>
        </div>
    `;
    modal.classList.add('active');
}

async function salvarEdicaoModalidade(modalidadeAntiga) {
    const novoNome = document.getElementById('editModalidadeNome').value.trim();
    if (!novoNome) {
        alert('Digite o novo nome da modalidade!');
        return;
    }
    if (modalidadesDisponiveis.includes(novoNome) && novoNome !== modalidadeAntiga) {
        alert(`A modalidade "${novoNome}" já existe!`);
        return;
    }
    const index = modalidadesDisponiveis.indexOf(modalidadeAntiga);
    if (index !== -1) {
        modalidadesDisponiveis[index] = novoNome;
    }
    const ok = await salvarModalidades();
    if (!ok) {
        if (index !== -1) modalidadesDisponiveis[index] = modalidadeAntiga; // desfaz
        return;
    }
    horariosConfig.forEach(turma => {
        if (turma.modalidade === modalidadeAntiga) {
            turma.modalidade = novoNome;
        }
    });
    alunos.forEach(aluno => {
        if (aluno.modalidade === modalidadeAntiga) {
            aluno.modalidade = novoNome;
            salvarAluno(aluno);
        }
    });
    salvarTurmas();
    atualizarDropdownsModalidade();
    fecharSuperModal();
    renderModalidadesList();
    renderizarTudo();
    mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Modalidade "${modalidadeAntiga}" alterada para "${novoNome}" com sucesso!`);
}

// ============================================================
// FUNÇÕES DE EXPERIMENTAIS - RENDERIZAÇÃO (MANTIDA IGUAL)
// ============================================================
function renderExperimentaisFuturos() {
    const body = document.getElementById('experimentaisFuturosBody');
    if (!body) return;
    const hoje = formatarDataISO();
    const busca = document.getElementById('buscarExpFuturo')?.value.toLowerCase() || '';
    
    let futuros = experimentais.filter(e => {
        if (e.status !== 'agendado') return false;
        if (!e.dataAgendada) return false;
        return e.dataAgendada >= hoje;
    });
    
    futuros.sort((a, b) => a.dataAgendada.localeCompare(b.dataAgendada));
    
    if (busca) {
        futuros = futuros.filter(e => e.nome.toLowerCase().includes(busca) || e.telefone.includes(busca));
    }
    
    if (futuros.length === 0) {
        body.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:40px;"><i data-lucide="inbox" class="ic-sm"></i> Nenhuma aula experimental futura agendada</td></tr>';
        return;
    }
    
    body.innerHTML = futuros.map(exp => {
        const horario = horariosConfig.find(h => h.id === exp.horario_id);
        const dataFormatada = exp.dataAgendada ? formatarDataBR(exp.dataAgendada) : '—';
        
        return `
            <tr style="border-bottom:1px solid #E2E8F0;">
                <td style="padding:12px;"><strong>${dataFormatada}</strong></td>
                <td style="padding:12px;">${horario ? horario.horario : '??'} - ${exp.dia || ''}</td>
                <td style="padding:12px;"><strong>${exp.nome}</strong></td>
                <td style="padding:12px;">${exp.telefone}</td>
                <td style="padding:12px;"><span style="background:#FEF3C7;color:#006FA6;padding:4px 8px;border-radius:8px;font-size:0.75rem;"><i data-lucide="calendar" class="ic-sm"></i> Agendado</span></td>
                <td style="padding:12px;display:flex;gap:6px;flex-wrap:wrap;">
                    <a href="https://wa.me/55${String(exp.telefone).replace(/\D/g,'')}" target="_blank" style="background:#25d366;color:white;padding:5px 10px;border-radius:6px;text-decoration:none;font-size:0.75rem;"><i data-lucide="message-circle" class="ic-sm"></i> WhatsApp</a>
                    <button onclick="abrirEdicaoExperimental(${exp.id})" style="background:#E0F4FC;color:#006FA6;border:none;padding:5px 10px;border-radius:6px;cursor:pointer;font-size:0.75rem;"><i data-lucide="pencil" class="ic-sm"></i> Editar</button>
                    <button onclick="cancelarExperimental(${exp.id})" style="background:#FDE2E4;color:#ED1C35;border:none;padding:5px 10px;border-radius:6px;cursor:pointer;font-size:0.75rem;"><i data-lucide="trash-2" class="ic-sm"></i> Cancelar</button>
                </td>
            </tr>
        `;
    }).join('');
}

function abrirEdicaoExperimental(expId) {
    const exp = experimentais.find(e => e.id === expId);
    if (!exp) return;
    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    titulo.innerHTML = '<i data-lucide="pencil" class="ic-sm"></i> Editar Aula Experimental';
    corpo.innerHTML = `
        <div style="max-width:500px;margin:0 auto;">
            <div style="margin-bottom:15px;"><label>Nome:</label><input type="text" id="editExpNome" class="search-input-field" value="${exp.nome}"></div>
            <div style="margin-bottom:15px;"><label>Telefone:</label><input type="text" id="editExpTelefone" class="search-input-field" value="${exp.telefone}"></div>
            <div style="margin-bottom:15px;"><label>Data da Aula:</label><input type="date" id="editExpData" class="search-input-field" value="${exp.dataAgendada || ''}"></div>
            <div style="margin-bottom:15px;"><label>Modalidade:</label>
                <select id="editExpModalidade" class="form-select-field" onchange="carregarDiasExpEdicao()">
                    <option value="">-- Selecione --</option>
                    ${[...new Set(horariosConfig.map(h => h.modalidade))].map(m => `<option value="${m}" ${exp.modalidade === m ? 'selected' : ''}>${m}</option>`).join('')}
                </select>
            </div>
            <div style="margin-bottom:15px;"><label>Dia da Semana:</label>
                <select id="editExpDia" class="form-select-field" onchange="carregarHorariosExpEdicao()">
                    <option value="">-- Selecione a modalidade primeiro --</option>
                </select>
            </div>
            <div style="margin-bottom:15px;"><label>Horário:</label>
                <select id="editExpHorario" class="form-select-field">
                    <option value="">-- Selecione o dia --</option>
                </select>
            </div>
            <div class="form-actions-row" style="margin-top:20px;">
                <button class="btn-save-modal" onclick="salvarEdicaoExperimental(${exp.id})"><i data-lucide="save" class="ic-sm"></i> Salvar</button>
                <button class="btn-discard-modal" onclick="fecharSuperModal(); renderExperimentaisFuturos();">Cancelar</button>
            </div>
        </div>
    `;
    setTimeout(() => {
        const modalidadeSelect = document.getElementById('editExpModalidade');
        if (modalidadeSelect && exp.modalidade) {
            modalidadeSelect.value = exp.modalidade;
            carregarDiasExpEdicao();
            setTimeout(() => {
                const diaSelect = document.getElementById('editExpDia');
                if (diaSelect && exp.dia) {
                    diaSelect.value = exp.dia;
                    carregarHorariosExpEdicao();
                    setTimeout(() => {
                        const horarioSelect = document.getElementById('editExpHorario');
                        if (horarioSelect && exp.horario_id) {
                            horarioSelect.value = exp.horario_id + '_' + exp.dia;
                        }
                    }, 100);
                }
            }, 100);
        }
    }, 50);
    modal.classList.add('active');
}

function carregarDiasExpEdicao() {
    const modalidade = document.getElementById('editExpModalidade').value;
    const diaSelect = document.getElementById('editExpDia');
    if (!modalidade) {
        diaSelect.innerHTML = '<option value="">-- Selecione a modalidade --</option>';
        diaSelect.disabled = true;
        return;
    }
    const dias = [...new Set(horariosConfig.filter(h => h.modalidade === modalidade).flatMap(h => h.dias))];
    const ordem = ['Segunda','Terça','Quarta','Quinta','Sexta','Sábado'];
    dias.sort((a, b) => ordem.indexOf(a) - ordem.indexOf(b));
    diaSelect.innerHTML = '<option value="">-- Selecione --</option>' + dias.map(d => `<option value="${d}">${d}</option>`).join('');
    diaSelect.disabled = false;
}

function carregarHorariosExpEdicao() {
    const modalidade = document.getElementById('editExpModalidade').value;
    const dia = document.getElementById('editExpDia').value;
    const horarioSelect = document.getElementById('editExpHorario');
    if (!dia) {
        horarioSelect.innerHTML = '<option value="">-- Selecione o dia --</option>';
        horarioSelect.disabled = true;
        return;
    }
    const horarios = horariosConfig.filter(h => h.modalidade === modalidade && h.dias.includes(dia));
    horarioSelect.innerHTML = '<option value="">-- Selecione --</option>' + horarios.map(h => `<option value="${h.id}_${dia}">${h.horario}</option>`).join('');
    horarioSelect.disabled = false;
}

function salvarEdicaoExperimental(expId) {
    const exp = experimentais.find(e => e.id === expId);
    if (!exp) return;
    const novoNome = document.getElementById('editExpNome').value.trim();
    const novoTelefone = document.getElementById('editExpTelefone').value.trim();
    const novaData = document.getElementById('editExpData').value;
    const valorHorario = document.getElementById('editExpHorario').value;
    if (!novoNome || !novoTelefone) { alert('Nome e telefone são obrigatórios!'); return; }
    if (!novaData) { alert('Selecione a data!'); return; }
    if (!valorHorario) { alert('Selecione o horário!'); return; }
    const [hId, dia] = valorHorario.split('_');
    const modalidade = document.getElementById('editExpModalidade').value;
    exp.nome = novoNome;
    exp.telefone = novoTelefone;
    exp.dataAgendada = novaData;
    exp.horario_id = parseInt(hId);
    exp.dia = dia;
    exp.modalidade = modalidade;
    salvarExperimental(exp);
    fecharSuperModal();
    renderExperimentaisFuturos();
    renderizarTudo();
    renderPainelExperimentaisHoje();
    mostrarToast('<i data-lucide="check" class="ic-sm"></i> Experimental atualizada!');
}

function cancelarExperimental(expId) {
    if (!confirm('Cancelar esta aula experimental?')) return;
    const exp = experimentais.find(e => e.id === expId);
    if (exp) {
        excluirExperimental(exp.id);
        const index = experimentais.findIndex(e => e.id === expId);
        if (index !== -1) experimentais.splice(index, 1);
    }
    renderExperimentaisFuturos();
    renderizarTudo();
    renderPainelExperimentaisHoje();
    mostrarToast('<i data-lucide="check" class="ic-sm"></i> Experimental cancelada!');
}

// ============================================================
// HISTÓRICO DE EXPERIMENTAIS (MANTIDO IGUAL)
// ============================================================
let filtroStatusHistoricoExp = 'todos';

function abrirHistoricoExperimentais() {
    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    titulo.innerHTML = '<i data-lucide="clipboard-list" class="ic-sm"></i> Histórico de Aulas Experimentais';
    corpo.innerHTML = `
        <div style="margin-bottom:20px;">
            <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;margin-bottom:15px;">
                <div style="flex:1;min-width:150px;">
                    <label style="font-weight:bold;display:block;margin-bottom:5px;"><i data-lucide="calendar" class="ic-sm"></i> Período:</label>
                    <select id="filtroPeriodoHistorico" class="form-select-field" onchange="renderHistoricoExperimentais()" style="width:100%;padding:10px;">
                        <option value="7">Últimos 7 dias</option>
                        <option value="15">Últimos 15 dias</option>
                        <option value="30" selected>Últimos 30 dias</option>
                        <option value="60">Últimos 60 dias</option>
                        <option value="90">Últimos 90 dias</option>
                        <option value="180">Últimos 180 dias</option>
                        <option value="365">Últimos 365 dias</option>
                        <option value="0">Todos</option>
                    </select>
                </div>
                <div style="flex:1;min-width:150px;">
                    <label style="font-weight:bold;display:block;margin-bottom:5px;"><i data-lucide="search" class="ic-sm"></i> Buscar:</label>
                    <input type="text" id="buscarHistoricoExp" class="search-input-field" placeholder="Nome ou telefone..." oninput="renderHistoricoExperimentais()" style="width:100%;padding:10px;">
                </div>
                <div>
                    <button onclick="exportarHistoricoExperimentais()" style="background:#16A34A;color:white;border:none;padding:10px 15px;border-radius:8px;cursor:pointer;"><i data-lucide="bar-chart-3" class="ic-sm"></i> Exportar CSV</button>
                </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:15px;">
                <button class="filter-chip active" onclick="filtrarStatusHistoricoExp('todos', this)" style="padding:6px 14px;border-radius:8px;border:none;cursor:pointer;background:#006FA6;color:white;"><i data-lucide="clipboard-list" class="ic-sm"></i> Todos</button>
                <button class="filter-chip" onclick="filtrarStatusHistoricoExp('compareceu', this)" style="padding:6px 14px;border-radius:8px;border:none;cursor:pointer;background:#F7FAFC;"><i data-lucide="check" class="ic-sm"></i> Compareceram</button>
                <button class="filter-chip" onclick="filtrarStatusHistoricoExp('nao_compareceu', this)" style="padding:6px 14px;border-radius:8px;border:none;cursor:pointer;background:#F7FAFC;"><i data-lucide="x" class="ic-sm"></i> Faltaram</button>
                <button class="filter-chip" onclick="filtrarStatusHistoricoExp('desmarcou', this)" style="padding:6px 14px;border-radius:8px;border:none;cursor:pointer;background:#F7FAFC;"><i data-lucide="calendar-x" class="ic-sm"></i> Desmarcaram</button>
                <button class="filter-chip" onclick="filtrarStatusHistoricoExp('matriculados', this)" style="padding:6px 14px;border-radius:8px;border:none;cursor:pointer;background:#F7FAFC;"><i data-lucide="clipboard-list" class="ic-sm"></i> Efetivaram Matrícula</button>
            </div>
        </div>
        <div class="table-container" style="max-height:500px;overflow-y:auto;">
            <table style="width:100%;border-collapse:collapse;">
                <thead style="position:sticky;top:0;background:#F7FAFC;">
                    <tr>
                        <th style="padding:12px;text-align:left;">Data</th>
                        <th style="padding:12px;text-align:left;">Horário</th>
                        <th style="padding:12px;text-align:left;">Nome</th>
                        <th style="padding:12px;text-align:left;">Telefone</th>
                        <th style="padding:12px;text-align:left;">Status</th>
                        <th style="padding:12px;text-align:left;">Ações</th>
                    </tr>
                </thead>
                <tbody id="historicoExperimentaisBody"></tbody>
            </table>
        </div>
        <div style="margin-top:15px;padding:12px;background:#F7FAFC;border-radius:8px;display:flex;justify-content:space-between;flex-wrap:wrap;font-size:0.85rem;" id="historicoResumo">
            Carregando...
        </div>
    `;
    modal.classList.add('active');
    renderHistoricoExperimentais();
}

function filtrarStatusHistoricoExp(status, btn) {
    filtroStatusHistoricoExp = status;
    const container = btn.parentElement;
    container.querySelectorAll('.filter-chip').forEach(b => {
        b.style.background = '#F7FAFC';
        b.style.color = '#111827';
    });
    btn.style.background = '#006FA6';
    btn.style.color = 'white';
    renderHistoricoExperimentais();
}

async function renderHistoricoExperimentais() {
    const body = document.getElementById('historicoExperimentaisBody');
    if (!body) return;
    const periodoDias = parseInt(document.getElementById('filtroPeriodoHistorico')?.value || '30');
    const busca = document.getElementById('buscarHistoricoExp')?.value.toLowerCase() || '';
    const hoje = new Date();
    let dataLimite = null;
    if (periodoDias > 0) {
        dataLimite = new Date(hoje);
        dataLimite.setDate(dataLimite.getDate() - periodoDias);
    }
    const historicoExp = await carregarHistoricoExperimental(false);
    const hojeStr = formatarDataISO();
    const experimentaisPassados = experimentais.filter(e => {
        if (e.status === 'agendado') return false;
        if (e.dataAgendada && e.dataAgendada < hojeStr) return true;
        return e.status !== 'agendado';
    });
    let todos = [];
    historicoExp.forEach(item => {
        let dataItem = item.data || item.dataAgendada || '';
        if (item.timestamp) {
            const date = new Date(item.timestamp);
            dataItem = date.toISOString().split('T')[0];
        }
        todos.push({
            id: item.id || item._docId,
            data: dataItem,
            horario: item.horario || '??',
            nome: item.nome || 'Nome não informado',
            telefone: item.telefone || '',
            resultado: item.resultado || 'agendado',
            matriculado: item.matriculado || false,
            timestamp: item.timestamp || dataItem,
            origem: 'historico'
        });
    });
    experimentaisPassados.forEach(e => {
        const horario = horariosConfig.find(h => h.id === e.horario_id);
        todos.push({
            id: e.id,
            data: e.dataAgendada || '',
            horario: horario ? horario.horario : '??',
            nome: e.nome || 'Nome não informado',
            telefone: e.telefone || '',
            resultado: e.status || 'agendado',
            matriculado: false,
            timestamp: e.dataAgendada || new Date().toISOString(),
            origem: 'experimental'
        });
    });
    if (dataLimite) {
        todos = todos.filter(item => {
            if (!item.data) return false;
            let dataItem;
            if (item.data.includes('-')) {
                dataItem = new Date(item.data);
            } else {
                const partes = item.data.split('/');
                if (partes.length === 3) {
                    dataItem = new Date(partes[2], partes[1]-1, partes[0]);
                } else {
                    dataItem = new Date(item.data);
                }
            }
            if (isNaN(dataItem.getTime())) return true;
            return dataItem >= dataLimite && dataItem <= hoje;
        });
    }
    if (busca) {
        todos = todos.filter(item => 
            (item.nome || '').toLowerCase().includes(busca) || 
            (item.telefone || '').includes(busca)
        );
    }
    if (filtroStatusHistoricoExp === 'compareceu') {
        todos = todos.filter(item => item.resultado === 'compareceu');
    } else if (filtroStatusHistoricoExp === 'nao_compareceu') {
        todos = todos.filter(item => item.resultado === 'nao_compareceu');
    } else if (filtroStatusHistoricoExp === 'desmarcou') {
        todos = todos.filter(item => item.resultado === 'desmarcou');
    } else if (filtroStatusHistoricoExp === 'matriculados') {
        todos = todos.filter(item => item.matriculado === true);
    }
    todos.sort((a, b) => {
        if (a.timestamp && b.timestamp) return b.timestamp.localeCompare(a.timestamp);
        return (b.data || '').localeCompare(a.data || '');
    });
    const total = todos.length;
    const compareceram = todos.filter(t => t.resultado === 'compareceu').length;
    const faltaram = todos.filter(t => t.resultado === 'nao_compareceu').length;
    const desmarcaram = todos.filter(t => t.resultado === 'desmarcou').length;
    const matriculados = todos.filter(t => t.matriculado === true).length;
    const taxaConversao = total > 0 ? Math.round((matriculados / total) * 100) : 0;
    const resumo = document.getElementById('historicoResumo');
    if (resumo) {
        resumo.innerHTML = `
            <span><i data-lucide="bar-chart-3" class="ic-sm"></i> Total: <strong>${total}</strong></span>
            <span><i data-lucide="check" class="ic-sm"></i> Compareceram: <strong style="color:#15803D;">${compareceram}</strong></span>
            <span><i data-lucide="x" class="ic-sm"></i> Faltaram: <strong style="color:#ED1C35;">${faltaram}</strong></span>
            <span><i data-lucide="calendar-x" class="ic-sm"></i> Desmarcaram: <strong style="color:#B45309;">${desmarcaram}</strong></span>
            <span><i data-lucide="clipboard-list" class="ic-sm"></i> Matriculados: <strong style="color:#006FA6;">${matriculados}</strong></span>
            <span><i data-lucide="target" class="ic-sm"></i> Taxa de Conversão: <strong style="color:#006FA6;">${taxaConversao}%</strong></span>
        `;
    }
    if (todos.length === 0) {
        body.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:40px;"><i data-lucide="inbox" class="ic-sm"></i> Nenhuma aula experimental encontrada neste período</td></tr>';
        return;
    }
    body.innerHTML = todos.map(item => {
        let statusHtml = '';
        const resultado = item.resultado || '';
        if (resultado === 'compareceu') {
            statusHtml = '<span style="background:#DCFCE7;color:#15803D;padding:4px 10px;border-radius:8px;font-size:0.75rem;"><i data-lucide="check" class="ic-sm"></i> Compareceu</span>';
        } else if (resultado === 'nao_compareceu') {
            statusHtml = '<span style="background:#FDE2E4;color:#ED1C35;padding:4px 10px;border-radius:8px;font-size:0.75rem;"><i data-lucide="x" class="ic-sm"></i> Faltou</span>';
        } else if (resultado === 'desmarcou') {
            statusHtml = '<span style="background:#FEF3C7;color:#B45309;padding:4px 10px;border-radius:8px;font-size:0.75rem;"><i data-lucide="calendar-x" class="ic-sm"></i> Desmarcou</span>';
        } else {
            statusHtml = '<span style="background:#FEF3C7;color:#006FA6;padding:4px 10px;border-radius:8px;font-size:0.75rem;"><i data-lucide="calendar" class="ic-sm"></i> Agendado</span>';
        }
        if (item.matriculado) {
            statusHtml += ' <span style="background:#E0F4FC;color:#374151;padding:4px 10px;border-radius:8px;font-size:0.75rem;"><i data-lucide="clipboard-list" class="ic-sm"></i> Matriculado</span>';
        }
        const dataFormatada = item.data && item.data.includes('-') ? formatarDataBR(item.data) : (item.data || '—');
        const telefone = item.telefone || '';
        const id = item.id || '';
        const origem = item.origem || 'historico';
        return `
            <tr style="border-bottom:1px solid #E2E8F0;">
                <td style="padding:12px;">${dataFormatada}</td>
                <td style="padding:12px;">${item.horario}</td>
                <td style="padding:12px;"><strong>${item.nome}</strong></td>
                <td style="padding:12px;">${telefone}</td>
                <td style="padding:12px;">${statusHtml}</td>
                <td style="padding:12px;display:flex;gap:4px;flex-wrap:wrap;">
                    <button onclick="editarStatusExperimental('${id}', 'compareceu', '${origem}')" style="background:#16A34A;color:white;border:none;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:0.7rem;"><i data-lucide="check" class="ic-sm"></i></button>
                    <button onclick="editarStatusExperimental('${id}', 'nao_compareceu', '${origem}')" style="background:#ED1C35;color:white;border:none;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:0.7rem;"><i data-lucide="x" class="ic-sm"></i></button>
                    <button onclick="editarStatusExperimental('${id}', 'desmarcou', '${origem}')" title="Desmarcou" style="background:#F59E0B;color:white;border:none;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:0.7rem;"><i data-lucide="calendar-x" class="ic-sm"></i></button>
                    <button onclick="editarMatriculaExperimental('${id}', '${origem}')" style="background:#006FA6;color:white;border:none;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:0.7rem;"><i data-lucide="clipboard-list" class="ic-sm"></i></button>
                    <button onclick="excluirExperimentalHistorico('${id}', '${origem}')" style="background:#FDE2E4;color:#ED1C35;border:none;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:0.7rem;" title="Excluir"><i data-lucide="trash-2" class="ic-sm"></i></button>
                    ${telefone ? `<a href="https://wa.me/55${String(telefone).replace(/\D/g,'')}" target="_blank" style="background:#25d366;color:white;padding:4px 10px;border-radius:6px;text-decoration:none;font-size:0.7rem;"><i data-lucide="message-circle" class="ic-sm"></i></a>` : ''}
                </td>
            </tr>
        `;
    }).join('');
}

async function editarStatusExperimental(id, novoStatus, origem) {
    if (!id) {
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> ID não encontrado!', 'erro');
        return;
    }
    try {
        if (origem === 'historico') {
            const { error } = await supabaseClient
                .from('historico_experimentais')
                .update({ resultado: novoStatus })
                .eq('id', id);
            if (error) throw error;
            mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Status alterado para ${novoStatus === 'compareceu' ? 'Compareceu' : novoStatus === 'desmarcou' ? 'Desmarcou' : 'Faltou'}!`);
        } else if (origem === 'experimental') {
            const exp = experimentais.find(e => e.id == id);
            if (exp) {
                exp.status = novoStatus;
                await salvarExperimental(exp);
                mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Status alterado para ${novoStatus === 'compareceu' ? 'Compareceu' : novoStatus === 'desmarcou' ? 'Desmarcou' : 'Faltou'}!`);
            } else {
                mostrarToast('<i data-lucide="x" class="ic-sm"></i> Experimental não encontrado!', 'erro');
                return;
            }
        }
        renderHistoricoExperimentais();
        renderizarTudo();
        renderPainelExperimentaisHoje();
    } catch (erro) {
        console.error('❌ Erro ao editar status:', erro);
        mostrarToast(`<i data-lucide="x" class="ic-sm"></i> Erro: ${erro.message}`, 'erro');
    }
}

async function editarMatriculaExperimental(id, origem) {
    if (!id) {
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> ID não encontrado!', 'erro');
        return;
    }
    try {
        if (origem === 'historico') {
            const { data, error } = await supabaseClient
                .from('historico_experimentais')
                .select('*')
                .eq('id', id)
                .single();
            if (error) throw error;
            const novoStatus = data.matriculado ? false : true;
            const { error: updateError } = await supabaseClient
                .from('historico_experimentais')
                .update({ matriculado: novoStatus })
                .eq('id', id);
            if (updateError) throw updateError;
            mostrarToast(`<i data-lucide="check" class="ic-sm"></i> ${novoStatus ? 'Matrícula efetivada' : 'Matrícula removida'}!`);
        } else if (origem === 'experimental') {
            const exp = experimentais.find(e => e.id == id);
            if (exp) {
                await matricularExperimentalInSuper(exp.id);
                return;
            } else {
                mostrarToast('<i data-lucide="x" class="ic-sm"></i> Experimental não encontrado!', 'erro');
                return;
            }
        }
        renderHistoricoExperimentais();
        renderizarTudo();
    } catch (erro) {
        console.error('❌ Erro ao editar matrícula:', erro);
        mostrarToast(`<i data-lucide="x" class="ic-sm"></i> Erro: ${erro.message}`, 'erro');
    }
}

function exportarHistoricoExperimentais() {
    const body = document.getElementById('historicoExperimentaisBody');
    if (!body) return;
    const rows = [];
    const cabecalho = ['Data', 'Horário', 'Nome', 'Telefone', 'Status', 'Matriculado'];
    rows.push(cabecalho);
    document.querySelectorAll('#historicoExperimentaisBody tr').forEach(tr => {
        const cells = tr.querySelectorAll('td');
        if (cells.length >= 5) {
            const data = cells[0]?.innerText || '';
            const horario = cells[1]?.innerText || '';
            const nome = cells[2]?.innerText || '';
            const telefone = cells[3]?.innerText || '';
            const status = cells[4]?.innerText?.replace(/\n/g, ' ').trim() || '';
            const matriculado = status.includes('Matriculado') ? 'Sim' : 'Não';
            rows.push([data, horario, nome, telefone, status, matriculado]);
        }
    });
    const csv = rows.map(row => row.join(',')).join('\n');
    const blob = new Blob(["\uFEFF" + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dataAtual = formatarData().replace(/\//g, '-');
    a.href = url;
    a.download = `historico_experimentais_${dataAtual}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    mostrarToast('<i data-lucide="check" class="ic-sm"></i> Histórico exportado!');
}

async function excluirExperimentalHistorico(id, origem) {
    if (!id) {
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> ID não encontrado!', 'erro');
        return;
    }
    if (!confirm('Tem certeza que deseja excluir este registro do histórico?\n\nEsta ação NÃO pode ser desfeita!')) {
        return;
    }
    try {
        if (origem === 'historico') {
            const { error } = await supabaseClient
                .from('historico_experimentais')
                .delete()
                .eq('id', id);
            if (error) throw error;
            mostrarToast('<i data-lucide="check" class="ic-sm"></i> Registro excluído do histórico!');
        } else if (origem === 'experimental') {
            const exp = experimentais.find(e => e.id == id);
            if (exp) {
                await excluirExperimental(id);
                const index = experimentais.findIndex(e => e.id == id);
                if (index !== -1) experimentais.splice(index, 1);
                mostrarToast('<i data-lucide="check" class="ic-sm"></i> Experimental excluído!');
            } else {
                mostrarToast('<i data-lucide="x" class="ic-sm"></i> Experimental não encontrado!', 'erro');
                return;
            }
        }
        renderHistoricoExperimentais();
        renderizarTudo();
        renderPainelExperimentaisHoje();
    } catch (erro) {
        console.error('❌ Erro ao excluir:', erro);
        mostrarToast(`<i data-lucide="x" class="ic-sm"></i> Erro: ${erro.message}`, 'erro');
    }
}

// ============================================================
// FUNÇÕES DE LISTAS (ALUNOS) - MANTIDAS IGUAIS
// ============================================================
let listaAlunosFiltro = 'todos';

function filtrarListaAlunos(tipo, btn) {
    listaAlunosFiltro = tipo;
    const container = btn.parentElement;
    container.querySelectorAll('.filter-chip').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    renderStudentTableSuper();
}

function renderStudentTableSuper() {
    const body = document.getElementById('superStudentTableBody');
    if (!body) return;
    const txt = document.getElementById('superStudentSearch')?.value.toLowerCase() || '';
    let filtrados = alunos.filter(a => {
        const match = String(a.nome).toLowerCase().includes(txt) || String(a.telefone).includes(txt) || String(a.codigo).includes(txt);
        if (listaAlunosFiltro === 'pausados') return match && a.status === 'PAUSADO';
        if (listaAlunosFiltro === 'trancados') return match && a.status === 'TRANCADO';
        return match;
    });
    body.innerHTML = filtrados.map(a => {
        const fin = verificarVencimento(a.vencimento);
        const dateClean = limparData(a.vencimento);
        let dParticipa = [];
        if (a.seg) dParticipa.push("Seg"); if (a.ter) dParticipa.push("Ter");
        if (a.qua) dParticipa.push("Qua"); if (a.qui) dParticipa.push("Qui");
        if (a.sex) dParticipa.push("Sex"); if (a.sab) dParticipa.push("Sáb");
        return `
            <tr>
                <td style="padding:8px;">#${a.codigo}</td>
                <td style="padding:8px;"><strong>${a.nome}</strong></td>
                <td style="padding:8px;">${a.telefone}</td>
                <td style="padding:8px;"><span class="badge ${fin.vencido ? 'badge-vencido' : 'badge-emdia'}">${dateClean}</span></td>
                <td style="padding:8px;">${badgeStatus(a.status)}</td>
                <td style="padding:8px;">${dParticipa.join(', ') || 'Nenhum'}</td>
                <td style="padding:8px;display:flex;gap:6px;flex-wrap:wrap;">
                    <a href="https://wa.me/55${String(a.telefone).replace(/\D/g,'')}" target="_blank" class="btn-whatsapp-speed" style="padding:5px 8px;font-size:0.7rem;"><i data-lucide="message-circle" class="ic-sm"></i> WA</a>
                    <button onclick="abrirEdicaoCompletaInline(${a.id},null)" style="background:#E0F4FC;color:#006FA6;border:none;padding:5px 8px;border-radius:6px;font-weight:bold;font-size:0.7rem;cursor:pointer;"><i data-lucide="pencil" class="ic-sm"></i> Editar</button>
                    <button onclick="abrirModalObs(${a.id},null)" style="background:#FEF3C7;color:#92400E;border:none;padding:5px 8px;border-radius:6px;font-weight:bold;font-size:0.7rem;cursor:pointer;"><i data-lucide="file-text" class="ic-sm"></i> Obs</button>
                    <button onclick="excluirAlunoPermanente(${a.id},null)" style="background:#FDE2E4;color:#ED1C35;border:none;padding:5px 8px;border-radius:6px;font-weight:bold;font-size:0.7rem;cursor:pointer;"><i data-lucide="trash-2" class="ic-sm"></i> Excluir</button>
                </td>
            </tr>
        `;
    }).join('');
}

function renderVencidosSuper() {
    const body = document.getElementById('superVencidosBody');
    if (!body) return;
    const txt = document.getElementById('superVencidosSearch')?.value.toLowerCase() || '';
    const vencidos = alunos.filter(a => {
        if (a.status === 'TRANCADO' || a.status === 'PAUSADO') return false;
        if (!verificarVencimento(a.vencimento).vencido) return false;
        if (!txt) return true;
        return String(a.nome).toLowerCase().includes(txt) || String(a.telefone).includes(txt) || String(a.codigo).includes(txt);
    });
    if (vencidos.length === 0) { body.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:30px;">${txt ? '<i data-lucide=\"search-x\" class=\"ic-sm\"></i> Nenhum aluno vencido encontrado' : '<i data-lucide=\"check\" class=\"ic-sm\"></i> Nenhum aluno vencido!'}</td></tr>`; return; }
    body.innerHTML = vencidos.map(a => {
        const fin = verificarVencimento(a.vencimento);
        const dateClean = limparData(a.vencimento);
        let dParticipa = [];
        if (a.seg) dParticipa.push("Seg"); if (a.ter) dParticipa.push("Ter");
        if (a.qua) dParticipa.push("Qua"); if (a.qui) dParticipa.push("Qui");
        if (a.sex) dParticipa.push("Sex"); if (a.sab) dParticipa.push("Sáb");
        return `<tr><td>#${a.codigo}</td><td><strong>${a.nome}</strong></td><td><a href="https://wa.me/55${String(a.telefone).replace(/\D/g,'')}" target="_blank" style="color:#25d366;"><i data-lucide="message-circle" class="ic-sm"></i> ${a.telefone}</a></td><td><span class="badge badge-vencido">${dateClean}</span></td><td>${badgeStatus(a.status)}</td><td>${dParticipa.join(', ') || 'Nenhum'}</td><td><button onclick="abrirEdicaoCompletaInline(${a.id},null)" style="background:#E0F4FC;color:#006FA6;border:none;padding:5px 8px;border-radius:6px;cursor:pointer;"><i data-lucide="pencil" class="ic-sm"></i> Editar</button><button onclick="abrirModalObs(${a.id},null)" style="background:#FEF3C7;color:#92400E;border:none;padding:5px 8px;border-radius:6px;cursor:pointer;"><i data-lucide="file-text" class="ic-sm"></i> Obs</button><button onclick="excluirAlunoPermanente(${a.id},null)" style="background:#FDE2E4;color:#ED1C35;border:none;padding:5px 8px;border-radius:6px;cursor:pointer;"><i data-lucide="trash-2" class="ic-sm"></i> Excluir</button></td></tr>`;
    }).join('');
}

function renderIncompletosSuper() {
    const body = document.getElementById('superIncompletosBody');
    if (!body) return;
    const inc = alunos.filter(a => a.status === 'PENDENTE' || (!a.seg && !a.ter && !a.qua && !a.qui && !a.sex && !a.sab));
    body.innerHTML = inc.map(a => {
        const diasSemana = ['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
        const gradeHtml = diasSemana.map(dia => {
            const campo = diasMap[dia];
            const turmasCompativeis = horariosConfig.filter(h => h.modalidade === a.modalidade && h.dias.includes(dia));
            return `<div style="display:flex;align-items:center;gap:5px;"><span style="font-size:0.7rem;width:40px;">${dia.substring(0,3)}:</span><select class="inc-select-${a.id}-${campo}" style="flex:1;"><option value="">--</option>${turmasCompativeis.map(h => `<option value="${h.id}">${h.horario}</option>`).join('')}</select></div>`;
        }).join('');
        return `<tr><td>${a.nome}</td><td><div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:4px;">${gradeHtml}</div></td><td><button class="btn-save" data-id="${a.id}"><i data-lucide="save" class="ic-sm"></i> Salvar</button></td></tr>`;
    }).join('');
    document.querySelectorAll('.btn-save').forEach(btn => btn.addEventListener('click', function() { vincularIncompleto(this.getAttribute('data-id')); }));
}

function vincularIncompleto(id) {
    const al = alunos.find(a => Number(a.id) === Number(id));
    if (!al) return;
    ['seg','ter','qua','qui','sex','sab'].forEach(campo => {
        const select = document.querySelector(`.inc-select-${al.id}-${campo}`);
        if (select && select.value) al[campo] = parseInt(select.value);
    });
    al.status = 'ATIVO';
    salvarAluno(al);
    abrirSuperModal('incompletos');
}

// ============================================================
// FAB + FORMULÁRIOS (MANTIDOS IGUAIS)
// ============================================================
function toggleFabMenu() { document.getElementById('fabContainer')?.classList.toggle('active'); }

function abrirFormularioSobreposto(tipo) {
    const modal = document.getElementById('globalSuperModal');
    const titulo = document.getElementById('superModalTitulo');
    const corpo = document.getElementById('superModalCorpo');
    if (!modal) return;
    document.getElementById('fabContainer')?.classList.remove('active');
    modal.classList.add('active');

    if (tipo === 'cadastro') {
        titulo.innerHTML = '<i data-lucide="clipboard-list" class="ic-sm"></i> Matricular Novo Aluno';
        const diasSemana = ['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
        const diasMapLocal = { 'Segunda': 'seg', 'Terça': 'ter', 'Quarta': 'qua', 'Quinta': 'qui', 'Sexta': 'sex', 'Sábado': 'sab' };
        const selectGradeHtml = diasSemana.map(dia => `<div><label>${dia}:</label><select id="cadGrade${diasMapLocal[dia]}" class="form-select-field" onchange="atualizarCardsCadastro()"><option value="">[ Não treina ]</option></select><div id="cardDisponibilidade${diasMapLocal[dia]}" style="font-size:0.7rem;"></div></div>`).join('');
        corpo.innerHTML = `
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:15px;"><div><label>Código:</label><input type="number" id="fabCodigo" class="search-input-field"></div><div><label>Nome:</label><input type="text" id="fName" class="search-input-field"></div><div><label>Telefone:</label><input type="text" id="fPhone" class="search-input-field"></div><div><label>Vencimento:</label><input type="text" id="fVenc" class="search-input-field" value="${formatarData()}"></div><div style="grid-column:1/-1;"><label>Modalidade:</label><select id="fMod" class="form-select-field modalidade-select" onchange="filtrarTurmasPorModalidade()">${modalidadesDisponiveis.map(m => `<option value="${m}">${m}</option>`).join('')}</select></div></div>
            <div style="background:#EDF2F7;padding:15px;border-radius:8px;margin:15px 0;"><span style="font-weight:bold;"><i data-lucide="calendar-days" class="ic-sm"></i> Vincular Turmas:</span><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-top:10px;">${selectGradeHtml}</div></div>
            <div class="form-actions-row"><button class="btn-save-modal" onclick="salvarMatriculaFab()"><i data-lucide="save" class="ic-sm"></i> Matricular</button><button class="btn-discard-modal" onclick="fecharSuperModal()">Cancelar</button></div>
        `;
        filtrarTurmasPorModalidade();
    } else if (tipo === 'experimental') {
        titulo.innerHTML = '<i data-lucide="flask-conical" class="ic-sm"></i> Agendar Experimental';
        const modalidades = [...new Set(horariosConfig.map(h => h.modalidade))];
        corpo.innerHTML = `
            <div><div><label>Nome:</label><input type="text" id="fExpN" class="search-input-field"></div>
            <div style="margin-top:12px;"><label>Telefone:</label><input type="text" id="fExpP" class="search-input-field"></div>
            <div style="margin-top:12px;"><label>Data da Aula:</label><input type="date" id="fExpData" class="search-input-field" value="${formatarDataISO()}"></div>
            <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-top:12px;">
                <div><label>Modalidade:</label><select id="fExpMod" class="form-select-field" onchange="filtrarExpDias()"><option value="">-- Selecione --</option>${modalidades.map(m => `<option value="${m}">${m}</option>`).join('')}</select></div>
                <div><label>Dia:</label><select id="fExpDia" class="form-select-field" onchange="filtrarExpHorarios()" disabled><option value="">-- Selecione --</option></select></div>
                <div><label>Horário:</label><select id="fExpH" class="form-select-field" disabled><option value="">-- Selecione --</option></select></div>
            </div>
            <div id="expOcupacaoInfo" style="margin-top:12px;padding:10px;border-radius:8px;display:none;"></div>
            <div class="form-actions-row" style="margin-top:20px;"><button class="btn-save-modal" style="background:#006FA6;" onclick="salvarExpFab()"><i data-lucide="save" class="ic-sm"></i> Agendar</button><button class="btn-discard-modal" onclick="fecharSuperModal()">Cancelar</button></div>
        `;
    }
}

function atualizarCardsCadastro() {
    const mod = document.getElementById('fMod').value;
    const dias = ['seg','ter','qua','qui','sex','sab'];
    const diasNomes = ['Segunda','Terça','Quarta','Quinta','Sexta','Sábado'];
    dias.forEach((campo, idx) => {
        const select = document.getElementById('cadGrade' + campo);
        const cardDiv = document.getElementById('cardDisponibilidade' + campo);
        if (select && select.value && cardDiv) {
            const horarioId = parseInt(select.value);
            const horario = horariosConfig.find(h => h.id === horarioId);
            if (horario) {
                const ocupacao = getOcupacaoHorarioDia(horarioId, [diasNomes[idx]]);
                const capacidade = horario.capacidade;
                let cor = '#16A34A';
                if (ocupacao >= capacidade) cor = '#ED1C35';
                else if (ocupacao >= capacidade * 0.7) cor = '#F59E0B';
                cardDiv.innerHTML = `<span style="color:${cor};"><i data-lucide="bar-chart-3" class="ic-sm"></i> ${ocupacao}/${capacidade}</span>`;
                if (ocupacao >= capacidade) cardDiv.innerHTML += ` <span style="color:#ED1C35;"><i data-lucide="triangle-alert" class="ic-sm"></i> Lotada!</span>`;
            }
        } else if (cardDiv) cardDiv.innerHTML = '';
    });
}

function filtrarTurmasPorModalidade() {
    const mod = document.getElementById('fMod').value;
    const dias = ['seg','ter','qua','qui','sex','sab'];
    const diasNomes = ['Segunda','Terça','Quarta','Quinta','Sexta','Sábado'];
    dias.forEach((campo, idx) => {
        const select = document.getElementById('cadGrade' + campo);
        if (!select) return;
        const turmas = horariosConfig.filter(hc => hc.dias.includes(diasNomes[idx]) && hc.modalidade === mod);
        select.innerHTML = '<option value="">[ Não treina ]</option>' + turmas.map(hc => `<option value="${hc.id}">${hc.horario}</option>`).join('');
        select.onchange = () => atualizarCardsCadastro();
    });
}

function filtrarExpDias() {
    const mod = document.getElementById('fExpMod').value;
    const selectDia = document.getElementById('fExpDia');
    const selectH = document.getElementById('fExpH');
    selectDia.innerHTML = '<option value="">-- Selecione --</option>';
    selectH.innerHTML = '<option value="">-- Selecione o dia --</option>';
    selectH.disabled = true;
    if (!mod) { selectDia.disabled = true; return; }
    const dias = [...new Set(horariosConfig.filter(h => h.modalidade === mod).flatMap(h => h.dias))];
    const ordem = ['Segunda','Terça','Quarta','Quinta','Sexta','Sábado'];
    dias.sort((a, b) => ordem.indexOf(a) - ordem.indexOf(b));
    dias.forEach(dia => selectDia.innerHTML += `<option value="${dia}">${dia}</option>`);
    selectDia.disabled = false;
}

function filtrarExpHorarios() {
    const mod = document.getElementById('fExpMod').value;
    const dia = document.getElementById('fExpDia').value;
    const selectH = document.getElementById('fExpH');
    selectH.innerHTML = '<option value="">-- Selecione --</option>';
    if (!dia) { selectH.disabled = true; return; }
    horariosConfig.filter(h => h.modalidade === mod && h.dias.includes(dia)).forEach(h => selectH.innerHTML += `<option value="${h.id}_${dia}">${h.horario}</option>`);
    selectH.disabled = false;
    selectH.onchange = () => {
        const valor = selectH.value;
        const infoDiv = document.getElementById('expOcupacaoInfo');
        if (!valor || !infoDiv) return;
        const [hId, diaSel] = valor.split('_');
        const horario = horariosConfig.find(h => h.id == parseInt(hId));
        if (horario) {
            const ocupacao = getOcupacaoHorarioDia(parseInt(hId), [diaSel]);
            infoDiv.style.display = 'block';
            infoDiv.style.background = '#E0F4FC';
            infoDiv.innerHTML = `<i data-lucide="bar-chart-3" class="ic-sm"></i> Ocupação: ${ocupacao}/${horario.capacidade}`;
            if (ocupacao >= horario.capacidade) infoDiv.innerHTML += ` <i data-lucide="triangle-alert" class="ic-sm"></i> Turma LOTADA!`;
        }
    };
}

// ============================================================
// SALVAR MATRÍCULA E EXPERIMENTAL (MANTIDOS IGUAIS)
// ============================================================
// Código repetido: avisa quem está usando e oferece abrir o cadastro dele para corrigir
function oferecerEditarCodigoEmUso(dono, codigo) {
    const ok = confirm(`Código ${codigo} já está em uso por "${dono.nome}" (telefone ${dono.telefone || 'sem telefone'}).\n\nSe o código dele estiver errado, você pode corrigir agora.\n\nAbrir o cadastro de "${dono.nome}" para editar o código?`);
    if (!ok) return;
    abrirSuperModal('alunos');
    abrirEdicaoCompletaInline(dono.id, null);
}

async function salvarMatriculaFab() {
    const codigo = document.getElementById('fabCodigo').value;
    const nome = document.getElementById('fName').value.trim();
    const telefone = document.getElementById('fPhone').value.trim();
    const modalidade = document.getElementById('fMod').value;
    const vencimento = document.getElementById('fVenc').value;
    
    if (!codigo) { alert('Digite o código do aluno!'); return; }
    if (!nome) { alert('Digite o nome do aluno!'); return; }
    if (!telefone) { alert('Digite o telefone do aluno!'); return; }
    
    const codigoNumero = parseInt(codigo);
    if (isNaN(codigoNumero)) {
        alert('Código inválido! Digite apenas números.');
        return;
    }
    
    const codigoExistente = alunos.find(a => Number(a.codigo) === Number(codigoNumero));
    if (codigoExistente) { 
        oferecerEditarCodigoEmUso(codigoExistente, codigoNumero);
        return; 
    }
    
    const seg = document.getElementById('cadGradeseg')?.value ? parseInt(document.getElementById('cadGradeseg').value) : null;
    const ter = document.getElementById('cadGradeter')?.value ? parseInt(document.getElementById('cadGradeter').value) : null;
    const qua = document.getElementById('cadGradequa')?.value ? parseInt(document.getElementById('cadGradequa').value) : null;
    const qui = document.getElementById('cadGradequi')?.value ? parseInt(document.getElementById('cadGradequi').value) : null;
    const sex = document.getElementById('cadGradesex')?.value ? parseInt(document.getElementById('cadGradesex').value) : null;
    const sab = document.getElementById('cadGradesab')?.value ? parseInt(document.getElementById('cadGradesab').value) : null;
    
    const temDias = [seg, ter, qua, qui, sex, sab].some(d => d !== null && d !== undefined && d !== '');
    const statusDef = temDias ? 'ATIVO' : 'PENDENTE';
    
    const novoAluno = { 
        codigo: codigoNumero,
        nome: nome,
        telefone: telefone,
        vencimento: vencimento || null,
        modalidade: modalidade || '',
        seg: seg,
        ter: ter,
        qua: qua,
        qui: qui,
        sex: sex,
        sab: sab,
        status: statusDef,
        observacao: ''
    };
    
    try {
        const alunoSalvo = await salvarAluno(novoAluno);
        alunos.push(alunoSalvo);
        renderizarTudo();
        renderPainelExperimentaisHoje();
        fecharSuperModal();
        mostrarToast(`<i data-lucide="check" class="ic-sm"></i> ${nome} matriculado com sucesso! (Código: ${codigoNumero})`);
    } catch (erro) {
        console.error('❌ Erro no cadastro:', erro);
        alert(`Erro ao salvar aluno: ${erro.message || 'Erro desconhecido'}`);
    }
}

function salvarExpFab() {
    const nome = document.getElementById('fExpN').value.trim();
    const telefone = document.getElementById('fExpP').value.trim();
    const data = document.getElementById('fExpData').value;
    const valor = document.getElementById('fExpH').value;
    
    if (!nome || !telefone || !valor) { 
        alert('Preencha todos os campos!'); 
        return; 
    }
    if (!data) { 
        alert('Selecione a data!'); 
        return; 
    }
    
    const [hId, dia] = valor.split('_');
    const modalidade = document.getElementById('fExpMod').value;
    
    const novoExp = { 
        nome: nome, 
        telefone: telefone, 
        dataAgendada: data,
        horario_id: parseInt(hId), 
        dia: dia, 
        status: 'agendado', 
        modalidade: modalidade || ''
    };
    
    mostrarToast('<i data-lucide="loader-circle" class="ic-sm"></i> Salvando...', 'sucesso');
    
    salvarExperimental(novoExp)
        .then((expSalvo) => {
            experimentais.push(expSalvo);
            renderizarTudo();
            renderPainelExperimentaisHoje();
            fecharSuperModal();
            mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Experimental agendada para ${formatarDataBR(data)}!`, 'sucesso');
            if (document.getElementById('experimentaisFuturosBody')) {
                renderExperimentaisFuturos();
            }
        })
        .catch((erro) => {
            console.error("❌ Falha ao salvar:", erro);
            mostrarToast('<i data-lucide="x" class="ic-sm"></i> Erro ao salvar experimental!', 'erro');
        });
}

function matricularExperimentalInSuper(id) {
    const exp = experimentais.find(e => e.id === id);
    if (!exp) return;
    fecharSuperModal();
    abrirFormularioSobreposto('cadastro');
    setTimeout(() => {
        const nEl = document.getElementById('fName');
        const pEl = document.getElementById('fPhone');
        if (nEl) nEl.value = exp.nome;
        if (pEl) pEl.value = exp.telefone;
        experimentais = experimentais.filter(e => e.id !== id);
        if (exp.id) excluirExperimental(exp.id);
        renderizarTudo();
        renderPainelExperimentaisHoje();
    }, 250);
}

// ============================================================
// FUNÇÕES DE EXPORTAÇÃO (MANTIDAS IGUAIS)
// ============================================================
function exportarCSV() {
    const header = [
        'Código',
        'Nome',
        'Telefone',
        'Modalidade Principal',
        'Vencimento',
        'Status',
        'Segunda',
        'Terça',
        'Quarta',
        'Quinta',
        'Sexta',
        'Sábado',
        'Observação'
    ];
    const rows = alunos.map(a => {
        const dias = ['seg','ter','qua','qui','sex','sab'];
        const diasNomes = ['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
        let diasInfo = dias.map((campo, idx) => {
            const hId = a[campo];
            if (hId) {
                const horario = horariosConfig.find(h => h.id == hId);
                return horario ? `${diasNomes[idx]}: ${horario.horario} (${horario.modalidade})` : '';
            }
            return '';
        });
        return [
            a.codigo || '',
            a.nome || '',
            a.telefone || '',
            a.modalidade || '',
            a.vencimento || '',
            a.status || 'ATIVO',
            diasInfo[0] || '',
            diasInfo[1] || '',
            diasInfo[2] || '',
            diasInfo[3] || '',
            diasInfo[4] || '',
            diasInfo[5] || '',
            (a.observacao || '').replace(/,/g, ';')
        ];
    });
    const csv = [header, ...rows].map(r => r.join(',')).join('\n');
    const blob = new Blob(["\uFEFF" + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dataAtual = formatarData().replace(/\//g, '-');
    a.href = url;
    a.download = `aquacontrol_completo_${dataAtual}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    mostrarToast('<i data-lucide="check" class="ic-sm"></i> CSV completo exportado com ' + alunos.length + ' alunos!');
}

function exportarRelatorioResumido() {
    const totalAlunos = contarAlunosUnicos();
    const { porTurno, capTotal, matriculadosTotal } = calcularOcupacaoPorTurno();
    const vencidos = alunos.filter(a => a.status !== 'TRANCADO' && a.status !== 'PAUSADO' && verificarVencimento(a.vencimento).vencido).length;
    const emDia = totalAlunos - vencidos;
    const resumo = [
        ['RELATÓRIO AQUACONTROL'],
        ['Data:', formatarData()],
        [''],
        ['RESUMO GERAL'],
        ['Total de Alunos Únicos:', totalAlunos],
        ['Alunos em Dia:', emDia],
        ['Alunos Vencidos:', vencidos],
        ['Capacidade Total:', capTotal],
        ['Matriculados (turmas):', matriculadosTotal],
        ['Vagas Livres:', Math.max(capTotal - matriculadosTotal, 0)],
        ['% Preenchida:', capTotal > 0 ? Math.round((matriculadosTotal / capTotal) * 100) + '%' : '0%'],
        [''],
        ['POR TURNO (matriculados / capacidade)'],
        ['Manhã:', `${porTurno.manha.mat} / ${porTurno.manha.cap}`],
        ['Tarde:', `${porTurno.tarde.mat} / ${porTurno.tarde.cap}`],
        ['Noite:', `${porTurno.noite.mat} / ${porTurno.noite.cap}`],
        ['Sábado:', `${porTurno.sabado.mat} / ${porTurno.sabado.cap}`],
        [''],
        ['ALUNOS DETALHADOS'],
        ['Código', 'Nome', 'Telefone', 'Modalidade', 'Vencimento', 'Status', 'Dias']
    ];
    alunos.forEach(a => {
        const dias = ['seg','ter','qua','qui','sex','sab'];
        const diasNomes = ['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
        let diasParticipa = dias.map((campo, idx) => {
            if (a[campo]) {
                const horario = horariosConfig.find(h => h.id == a[campo]);
                return horario ? `${diasNomes[idx]}(${horario.horario})` : '';
            }
            return '';
        }).filter(d => d).join(' | ');
        resumo.push([
            a.codigo || '',
            a.nome || '',
            a.telefone || '',
            a.modalidade || '',
            a.vencimento || '',
            a.status || 'ATIVO',
            diasParticipa || 'Nenhum'
        ]);
    });
    const csv = resumo.map(r => r.join(',')).join('\n');
    const blob = new Blob(["\uFEFF" + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dataAtual = formatarData().replace(/\//g, '-');
    a.href = url;
    a.download = `relatorio_aquacontrol_${dataAtual}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    mostrarToast('<i data-lucide="check" class="ic-sm"></i> Relatório exportado com sucesso!');
}

async function verificarSalvamento() {
    console.log("🔍 VERIFICANDO SALVAMENTO...");
    console.log("📊 Alunos na memória:", alunos.length);
    console.log("📊 Turmas na memória:", horariosConfig.length);
    try {
        const { data: alunosDB, error: errAlunos, count } = await supabaseClient
            .from('alunos')
            .select('*', { count: 'exact', head: true });
        const alunosFirebase = errAlunos ? 0 : count;
        console.log("📊 Alunos no Supabase:", alunosFirebase);
        const { data: configDB, error: errConfig } = await supabaseClient
            .from('config')
            .select('valor')
            .eq('chave', 'turmas')
            .single();
        let turmasFirebase = 0;
        if (configDB && configDB.valor) {
            const turmas = typeof configDB.valor === 'string' ? JSON.parse(configDB.valor) : configDB.valor;
            turmasFirebase = turmas.length;
        }
        console.log("📊 Turmas no Supabase:", turmasFirebase);
        let msg = `<i data-lucide="bar-chart-3" class="ic-sm"></i> Alunos: ${alunos.length} (memória) vs ${alunosFirebase} (Supabase)`;
        if (alunos.length === alunosFirebase) {
            msg += ' <i data-lucide="check" class="ic-sm"></i> OK';
            mostrarToast(msg, 'sucesso');
        } else {
            msg += ' <i data-lucide="triangle-alert" class="ic-sm"></i> DIFERENÇA!';
            mostrarToast(msg, 'erro');
        }
        let msgTurmas = `<i data-lucide="bar-chart-3" class="ic-sm"></i> Turmas: ${horariosConfig.length} (memória) vs ${turmasFirebase} (Supabase)`;
        if (horariosConfig.length === turmasFirebase) {
            msgTurmas += ' <i data-lucide="check" class="ic-sm"></i> OK';
            mostrarToast(msgTurmas, 'sucesso');
        } else {
            msgTurmas += ' <i data-lucide="triangle-alert" class="ic-sm"></i> DIFERENÇA!';
            mostrarToast(msgTurmas, 'erro');
        }
        console.log("✅ Verificação concluída!");
    } catch (erro) {
        console.error("❌ Erro ao verificar:", erro);
        mostrarToast('<i data-lucide="x" class="ic-sm"></i> Erro ao verificar dados!', 'erro');
    }
}

async function salvarTudo() {
    const btn = document.getElementById('btnSalvarTudo');
    if (btn) {
        btn.innerHTML = '<i data-lucide="loader-circle" class="ic-sm"></i> Salvando...';
        if (typeof lucide !== 'undefined') lucide.createIcons();
        btn.classList.add('salvando');
    }
    let sucesso = true;
    
    // Só salva se houver dirty flags
    if (dirtyFlags.turmas) {
        const turmasOk = await salvarTurmas();
        if (!turmasOk) sucesso = false;
        clearDirty('turmas');
    }
    
    if (dirtyFlags.alunos) {
        try {
            for (const aluno of alunos) {
                await salvarAluno(aluno);
            }
            clearDirty('alunos');
            console.log("✅ Alunos salvos com sucesso!");
        } catch (erro) {
            console.error("❌ Erro ao salvar alunos:", erro);
            sucesso = false;
        }
    }
    
    if (dirtyFlags.experimentais) {
        try {
            for (const exp of experimentais) {
                await salvarExperimental(exp);
            }
            clearDirty('experimentais');
            console.log("✅ Experimentais salvos com sucesso!");
        } catch (erro) {
            console.error("❌ Erro ao salvar experimentais:", erro);
            sucesso = false;
        }
    }
    
    if (btn) {
        btn.innerHTML = '<i data-lucide="save" class="ic-sm"></i> SALVAR TUDO';
        if (typeof lucide !== 'undefined') lucide.createIcons();
        btn.classList.remove('salvando');
        if (sucesso) {
            btn.classList.add('salvo');
            mostrarToast('<i data-lucide="check" class="ic-sm"></i> Todos os dados salvos com sucesso!', 'sucesso');
        } else {
            mostrarToast('<i data-lucide="x" class="ic-sm"></i> Erro ao salvar alguns dados!', 'erro');
        }
        setTimeout(() => btn.classList.remove('salvo'), 3000);
    }
}

function corrigirAlunosComCodigoInvalido() {
    let corrigidos = 0;
    alunos.forEach(aluno => {
        if (isNaN(aluno.codigo) || aluno.codigo === null || aluno.codigo === undefined || aluno.codigo === '') {
            const novoCodigo = 2000 + corrigidos;
            aluno.codigo = novoCodigo;
            corrigidos++;
            console.log(`Corrigido: ${aluno.nome} recebeu código ${novoCodigo}`);
            salvarAluno(aluno);
        }
    });
    if (corrigidos > 0) {
        mostrarToast(`<i data-lucide="check" class="ic-sm"></i> Corrigidos ${corrigidos} alunos com código inválido!`);
        renderizarTudo();
        renderStudentTableSuper();
    } else {
        console.log("Nenhum aluno com código inválido encontrado");
    }
}

function toggleTheme() {
    const isDark = document.body.classList.toggle('dark');
    localStorage.setItem('aqua_theme', isDark ? 'dark' : 'light');
    document.getElementById('themeIcon').innerHTML = isDark ? '<i data-lucide="sun" class="ic-sm"></i>' : '<i data-lucide="moon" class="ic-sm"></i>';
    if (typeof lucide !== 'undefined') lucide.createIcons();
}

(function() { 
    if (localStorage.getItem('aqua_theme') === 'dark') document.body.classList.add('dark'); 
})();

// ============================================================
// INICIALIZAÇÃO
// ============================================================
window.onload = function() {
    if (localStorage.getItem("aqua_authenticated") === "true") {
        document.getElementById("loginScreen").style.display = "none";
        document.getElementById("appContainer").style.display = "block";
        carregarDados();
        inserirBotaoReposicao();
    }
    // Auto-save a cada 1 hora (configurado no CACHE_CONFIG)
    // O startAutoSave é chamado dentro de carregarDados()
    
    // Atualização de UI a cada 30 segundos (apenas renderização, sem requisições)
    setInterval(() => { 
        renderPainelExperimentaisHoje(); 
        renderizarTudo(); 
    }, 30000);
};

// Insere o botão "Marcar Reposição" na barra de ações, ao lado do botão de criar turma
function inserirBotaoReposicao() {
    const btnCriarTurma = document.querySelector('[onclick="abrirCriarTurma()"]');
    if (!btnCriarTurma || document.getElementById('btnMarcarReposicao')) return;
    const btnReposicao = document.createElement('button');
    btnReposicao.id = 'btnMarcarReposicao';
    btnReposicao.innerHTML = '<i data-lucide="refresh-cw" class="ic-sm"></i> Marcar Reposição';
    btnReposicao.onclick = abrirMarcarReposicao;
    btnReposicao.style.cssText = btnCriarTurma.style.cssText || 'background:#374151;color:white;border:none;padding:10px 16px;border-radius:8px;cursor:pointer;font-weight:bold;';
    btnReposicao.style.background = '#374151';
    btnCriarTurma.insertAdjacentElement('afterend', btnReposicao);
}

console.log(`🏊 AQUACONTROL v${SISTEMA_VERSAO} - Carregado com sucesso!`);
console.log(`📌 Data: ${new Date().toLocaleString()}`);
console.log(`🔗 Supabase: ${SUPABASE_URL}`);
console.log(`⏱️ Auto-save a cada ${CACHE_CONFIG.AUTO_SAVE_INTERVAL / 60000} minutos`);
console.log(`💾 Cache ativado com TTL de ${CACHE_CONFIG.TTL_ALUNOS / 60000} minutos para alunos`);
