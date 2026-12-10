'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UP_DIR = path.join(DATA_DIR, 'uploads');
const DEFAULT_PASSWORD = 'admin123';
const ENV_PASSWORD = process.env.ADMIN_PASSWORD || DEFAULT_PASSWORD;
const DEFAULT_FEE = 2390; // R$ 23,90
const BUNNYPAY_CASHIN_URL = 'https://app.bunnypag.com/api/v1/cashin';

fs.mkdirSync(UP_DIR, { recursive: true });

/* ------------------------------------------------------------------ */
/* HTML DA LOJA (/)                                                   */
/* ------------------------------------------------------------------ */
const STORE_HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Cardápio Digital</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
  body{background:#f5f6f8;color:#1f2937;padding-bottom:90px}
  .container{max-width:600px;margin:0 auto;background:#fff;min-height:100vh;box-shadow:0 0 20px rgba(0,0,0,.05)}
  .banner{height:150px;background:linear-gradient(135deg,#2563eb,#1d4ed8);background-size:cover;background-position:center;position:relative}
  .status-badge{position:absolute;top:12px;right:12px;background:#10b981;color:#fff;padding:4px 12px;border-radius:20px;font-size:12px;font-weight:700}
  .status-badge.closed{background:#ef4444}
  .store-info{text-align:center;padding:0 16px 16px;margin-top:-40px;position:relative}
  .logo{width:80px;height:80px;border-radius:16px;background:#fff;border:3px solid #fff;box-shadow:0 4px 10px rgba(0,0,0,.1);object-fit:cover;margin:0 auto 8px;display:block}
  .store-name{font-size:20px;font-weight:800;color:#111827}
  .delivery-tag{font-size:13px;color:#6b7280;margin-top:4px}
  .sticky-nav{position:sticky;top:0;background:#fff;z-index:20;border-bottom:1px solid #e5e7eb;padding:10px 12px;display:flex;gap:8px;overflow-x:auto;align-items:center}
  .sticky-nav::-webkit-scrollbar{display:none}
  .cat-btn{border:none;background:#f3f4f6;color:#374151;padding:8px 14px;border-radius:20px;font-size:13px;font-weight:600;white-space:nowrap;cursor:pointer}
  .cat-btn.active{background:#2563eb;color:#fff}
  .search-box{padding:10px 14px;border-bottom:1px solid #f3f4f6}
  .search-input{width:100%;padding:10px 14px;border:1px solid #e5e7eb;border-radius:10px;font-size:14px;background:#f9fafb}
  .cat-section{padding:16px 14px 4px}
  .cat-title{font-size:17px;font-weight:800;margin-bottom:12px;color:#111827}
  .prod-card{display:flex;justify-content:space-between;gap:12px;padding:12px;border:1px solid #f1f5f9;border-radius:12px;margin-bottom:10px;cursor:pointer;background:#fff}
  .prod-left{flex:1;display:flex;flex-direction:column;justify-content:space-between}
  .prod-name{font-size:15px;font-weight:700;color:#111827;margin-bottom:4px}
  .prod-desc{font-size:12px;color:#6b7280;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-bottom:8px}
  .prod-price{font-size:15px;font-weight:800;color:#16a34a}
  .prod-right{position:relative;width:88px;height:88px;flex-shrink:0}
  .prod-img{width:100%;height:100%;border-radius:10px;object-fit:cover;background:#f3f4f6}
  .add-plus{position:absolute;bottom:-6px;right:-6px;width:30px;height:30px;border-radius:50%;background:#2563eb;color:#fff;border:2px solid #fff;font-size:18px;font-weight:700;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 6px rgba(37,99,235,.4)}
  .cart-bar{position:fixed;bottom:0;left:0;right:0;background:#2563eb;color:#fff;padding:14px 20px;max-width:600px;margin:0 auto;display:none;justify-content:space-between;align-items:center;font-weight:700;cursor:pointer;z-index:30;border-radius:14px 14px 0 0}
  .modal{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;align-items:flex-end;justify-content:center;z-index:50}
  .modal.open{display:flex}
  .modal-box{background:#fff;width:100%;max-width:600px;max-height:90vh;border-radius:20px 20px 0 0;overflow-y:auto;padding:20px;position:relative}
  .close-btn{position:absolute;top:14px;right:16px;background:#f3f4f6;border:none;width:32px;height:32px;border-radius:50%;font-size:18px;cursor:pointer}
  .opt-group{margin:14px 0;border-top:1px solid #f3f4f6;padding-top:12px}
  .opt-title{font-size:14px;font-weight:700;margin-bottom:8px;display:flex;justify-content:space-between}
  .badge-req{background:#fee2e2;color:#dc2626;font-size:11px;padding:2px 8px;border-radius:6px}
  .opt-row{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #f9fafb;font-size:14px}
  .btn-primary{width:100%;background:#2563eb;color:#fff;border:none;padding:14px;border-radius:12px;font-size:15px;font-weight:700;cursor:pointer;margin-top:12px}
  .btn-primary:disabled{background:#9ca3af}
  .field{width:100%;padding:11px;border:1px solid #d1d5db;border-radius:10px;font-size:14px;margin-bottom:10px}
  .summary-row{display:flex;justify-content:space-between;font-size:14px;margin:6px 0}
  .pix-box{text-align:center;padding:10px 0}
  .qr-img{width:210px;height:210px;margin:12px auto;display:block;border:1px solid #e5e7eb;border-radius:12px;padding:8px}
  .pix-code{width:100%;padding:10px;font-size:12px;background:#f3f4f6;border:1px dashed #9ca3af;border-radius:8px;margin:10px 0;word-break:break-all}
</style>
</head>
<body>
<div class="container">
  <div class="banner" id="banner"><span class="status-badge" id="statusBadge">Aberto</span></div>
  <div class="store-info">
    <img id="logo" class="logo" src="data:image/svg+xml,%3Csvg xmlns='http://w3.org' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%232563eb'/%3E%3Ctext x='50' y='58' font-size='40' text-anchor='middle' fill='white'%3E🍔%3C/text%3E%3C/svg%3E">
    <div class="store-name" id="storeName">Carregando...</div>
    <div class="delivery-tag" id="feeTag">Taxa de entrega fixa: R$ 23,90</div>
  </div>
  <div class="search-box"><input type="text" id="searchInput" class="search-input" placeholder="🔍 Buscar produto no cardápio..."></div>
  <div class="sticky-nav" id="catNav"></div>
  <div id="menuList"></div>
</div>
<div class="cart-bar" id="cartBar" onclick="openCart()">
  <span id="cartCount">0 itens</span>
  <span>Ver Carrinho • <span id="cartTotalBar">R$ 0,00</span></span>
</div>
<div class="modal" id="prodModal">
  <div class="modal-box">
    <button class="close-btn" onclick="closeModal('prodModal')">✕</button>
    <h3 id="mName" style="font-size:18px;font-weight:800;padding-right:30px"></h3>
    <p id="mDesc" style="font-size:13px;color:#6b7280;margin:6px 0"></p>
    <div id="mFlavors" class="opt-group"></div>
    <div id="mAddons" class="opt-group"></div>
    <div class="opt-group"><div class="opt-title">Observação</div><input type="text" id="mNote" class="field" placeholder="Ex: Tirar cebola, ponto da carne..."></div>
    <div style="display:flex;align-items:center;justify-content:space-between;margin-top:10px">
      <div style="display:flex;align-items:center;gap:12px">
        <button onclick="chgQty(-1)" style="width:34px;height:34px;border-radius:8px;border:1px solid #d1d5db;font-size:18px">-</button>
        <strong id="mQty">1</strong>
        <button onclick="chgQty(1)" style="width:34px;height:34px;border-radius:8px;border:1px solid #d1d5db;font-size:18px">+</button>
      </div>
      <button class="btn-primary" style="width:auto;padding:12px 24px;margin:0" onclick="addToCart()">Adicionar • <span id="mBtnPrice">R$ 0,00</span></button>
    </div>
  </div>
</div>
<div class="modal" id="cartModal">
  <div class="modal-box">
    <button class="close-btn" onclick="closeModal('cartModal')">✕</button>
    <h3 style="font-size:18px;font-weight:800;margin-bottom:12px">Finalizar Pedido</h3>
    <div id="cartItems"></div>
    <div style="background:#f9fafb;padding:12px;border-radius:10px;margin:12px 0">
      <div class="summary-row"><span>Subtotal</span><span id="cSub">R$ 0,00</span></div>
      <div class="summary-row"><span>Taxa de entrega</span><span id="cFee">R$ 23,90</span></div>
      <div class="summary-row" style="font-weight:800;font-size:16px;border-top:1px solid #e5e7eb;padding-top:8px"><span>Total a Pagar</span><span id="cTot" style="color:#16a34a">R$ 0,00</span></div>
    </div>
    <input id="fName" class="field" placeholder="Seu Nome Completo *">
    <input id="fCpf" class="field" placeholder="Seu CPF (11 números) *" maxlength="14">
    <input id="fWpp" class="field" placeholder="WhatsApp com DDD *">
    <input id="fStreet" class="field" placeholder="Rua / Avenida *">
    <div style="display:flex;gap:8px">
      <input id="fNum" class="field" style="width:35%" placeholder="Número *">
      <input id="fNeigh" class="field" style="width:65%" placeholder="Bairro *">
    </div>
    <input id="fCity" class="field" placeholder="Cidade *">
    <input id="fComp" class="field" placeholder="Complemento / Referência">
    <button class="btn-primary" id="btnOrder" onclick="submitOrder()">Gerar Pix e Finalizar Pedido</button>
  </div>
</div>
<div class="modal" id="pixModal">
  <div class="modal-box pix-box">
    <button class="close-btn" onclick="closeModal('pixModal')">✕</button>
    <div id="pixStatusBadge" style="display:inline-block;background:#fef3c7;color:#d97706;padding:6px 14px;border-radius:20px;font-weight:700;font-size:13px">⏳ Aguardando Pagamento Pix</div>
    <h3 style="margin-top:10px;font-size:18px">Pague com Pix para confirmar</h3>
    <p style="font-size:13px;color:#6b7280;margin-top:4px">Valor total: <strong id="pixVal">R$ 0,00</strong></p>
    <img id="qrImg" class="qr-img" src="">
    <div class="pix-code" id="pixText"></div>
