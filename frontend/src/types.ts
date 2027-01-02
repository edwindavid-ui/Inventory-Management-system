export type Role = "owner" | "admin" | "manager" | "staff";

export interface Session {
  access_token: string;
  token_type: "bearer";
  expires_in: number;
  refresh_token: string;
  refresh_expires_at: string;
  tenant: { id: number; name?: string; slug?: string };
  user: { id: number; email: string; role: Role };
}

export interface Identity {
  user: { id: number; email: string };
  business: { id: number };
  role: Role;
}

export interface Product {
  id: number;
  name: string;
  quantity: number;
  price: number | string;
  category_id: number;
  supplier_id: number | null;
}

export interface Order {
  id: number;
  customer_id: number;
  customer_name: string;
  customer_email: string;
  status: string;
  payment_status: string;
}

export interface Dashboard {
  as_of: string;
  today: { revenue: number; successful_payment_transactions: number };
  inventory: {
    product_count: number;
    inventory_valuation_at_current_sale_prices: number;
    low_stock_count: number;
    out_of_stock_count: number;
    low_stock_threshold: number;
  };
  customers: { total: number };
  orders: {
    by_status: Record<string, number>;
    outstanding_payment_orders: number;
    cancelled_orders: number;
    cancelled_paid_orders_requiring_refund_review: number;
    failed_payment_transactions: number;
    orders_with_multiple_successful_payments: number;
  };
}

export interface OrderDetail {
  order_id: number;
  customer_id: number;
  customer_name: string;
  customer_email: string;
  status: string;
  payment_status: string;
  items: Array<{
    product_id: number;
    product_name: string;
    unit_price: number | string;
    quantity: number;
    subtotal: number | string;
  }>;
  total_amount: number | string;
}

export interface PaymentInitialization {
  authorization_url: string;
  access_code: string;
  reference: string;
  amount: number | string;
  currency: "NGN";
}

export interface PaymentVerification {
  reference: string;
  status: string;
  requires_refund?: boolean;
  reason?: string;
}
