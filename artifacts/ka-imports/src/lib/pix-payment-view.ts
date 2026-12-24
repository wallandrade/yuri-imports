/**
 * O que a tela do Pix mostra:
 * - depois de copiar o código (e da espera curta), "Aguardando pagamento";
 * - com o Pix já achado no extrato, só "Pix recebido";
 * - em qualquer um dos dois, o cliente pode pedir pra ver o código de novo.
 */
export type PixPaymentViewInput = {
  waitingAfterCopy: boolean;
  showCodeAgain: boolean;
  depositFound: boolean;
};

export function pixPaymentView(input: PixPaymentViewInput): { hideCode: boolean; showWaitingPanel: boolean } {
  const hideCode = (input.waitingAfterCopy || input.depositFound) && !input.showCodeAgain;
  return { hideCode, showWaitingPanel: hideCode && !input.depositFound };
}
