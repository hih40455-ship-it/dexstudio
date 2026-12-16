# DexStudio Server

Serve o DexStudio e liga o app às APIs do Roblox. Sem este servidor, o app continua funcionando, mas login, avatar real e Creator Store ficam desativados.

AVISO: este código foi escrito sem acesso à internet e NÃO foi testado contra os servidores do Roblox. Confirme cada endereço na documentação (create.roblox.com/docs) antes de lançar.

## O que faz
- `/` entrega o app (arquivo `index.html` (na mesma pasta do server.js)).
- `/auth/roblox` e `/auth/callback`: login com Roblox (OAuth 2.0 com PKCE, escopos `openid profile`).
- `/api/me`: quem está logado.
- `/api/avatar/full|bust|headshot`: imagem do avatar da conta (API de thumbnails).
- `/api/thumb/ID`: miniatura de um item.
- `/api/toolbox?q=`: busca na Creator Store (endpoint a confirmar na documentação; precisa de chave de API).

## Passo a passo
1. No Creator Hub do Roblox, registre um app OAuth 2.0. Redirect URL: `SEU_ENDERECO/auth/callback`. Escopos: `openid` e `profile`. Registrar exige conta com verificação de identidade, e liberar para o público exige revisão do Roblox.
2. (Opcional) Crie uma chave de API do Open Cloud com permissão de leitura da Creator Store, só para a busca.
3. Hospede esta pasta em um serviço que rode Node 18+ (Render, Railway, Fly.io...), com as variáveis:
   - `BASE_URL` = endereço público, por exemplo `https://dexstudio.gg`
   - `ROBLOX_CLIENT_ID` e `ROBLOX_CLIENT_SECRET` = dados do app OAuth
   - `ROBLOX_API_KEY` = chave da busca (opcional)
   - comando de início: `npm start`
4. Aponte o domínio dexstudio.gg para o serviço.
5. Abra o endereço, vá em Arquivo > Conta e toque em "Entrar com Roblox".

## Limites conhecidos
- Sessões ficam na memória: reiniciar o servidor desconecta todos.
- O avatar no Play é uma imagem 2D (sprite). O modelo 3D fica para uma próxima etapa.
- Itens da Creator Store aparecem com nome, foto e ID. Importar o modelo 3D exige conversão.
- Este projeto não é afiliado ao Roblox. Leia os termos de uso do Roblox antes de lançar.
