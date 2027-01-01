CREATE TABLE categories (
    id SERIAL PRIMARY KEY,
    name VARCHAR NOT NULL UNIQUE
);

CREATE TABLE suppliers (
    id SERIAL PRIMARY KEY,
    name VARCHAR NOT NULL,
    email VARCHAR NOT NULL UNIQUE,
    phone VARCHAR NOT NULL,
    address VARCHAR
);

CREATE TABLE customers (
    id SERIAL PRIMARY KEY,
    full_name VARCHAR(100) NOT NULL,
    email VARCHAR(255) NOT NULL UNIQUE,
    phone VARCHAR(20),
    address VARCHAR(255)
);

CREATE TABLE products (
    id SERIAL PRIMARY KEY,
    name VARCHAR NOT NULL,
    quantity INTEGER NOT NULL,
    price DOUBLE PRECISION NOT NULL,
    category_id INTEGER REFERENCES categories(id),
    supplier_id INTEGER REFERENCES suppliers(id)
);

CREATE TABLE orders (
    id SERIAL PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    customer_name VARCHAR NOT NULL,
    customer_email VARCHAR NOT NULL,
    status VARCHAR NOT NULL DEFAULT 'pending',
    payment_status VARCHAR NOT NULL DEFAULT 'unpaid'
);

CREATE TABLE order_items (
    id SERIAL PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id),
    product_id INTEGER NOT NULL REFERENCES products(id),
    quantity INTEGER NOT NULL,
    unit_price DOUBLE PRECISION NOT NULL
);

CREATE TABLE payment_transactions (
    id SERIAL PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id),
    reference VARCHAR NOT NULL UNIQUE,
    amount NUMERIC(12, 2) NOT NULL,
    provider VARCHAR NOT NULL,
    status VARCHAR NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT check_payment_transaction_status
        CHECK (status IN ('pending', 'success', 'failed'))
);

INSERT INTO categories (name) VALUES ('Legacy General');
INSERT INTO suppliers (name, email, phone, address)
VALUES ('Legacy Supplier', 'supplier@example.test', '08000000000', 'Legacy Address');
INSERT INTO customers (full_name, email, phone, address)
VALUES ('Legacy Customer', 'customer@example.test', '08000000001', 'Legacy Address');
INSERT INTO products (name, quantity, price, category_id, supplier_id)
VALUES ('Legacy Product', 12, 2500.00, 1, 1);
INSERT INTO orders (customer_id, customer_name, customer_email, status, payment_status)
VALUES (1, 'Legacy Customer', 'customer@example.test', 'pending', 'unpaid');
INSERT INTO order_items (order_id, product_id, quantity, unit_price)
VALUES (1, 1, 2, 2500.00);
INSERT INTO payment_transactions (order_id, reference, amount, provider, status)
VALUES (1, 'LEGACY-PENDING-001', 5000.00, 'paystack', 'pending');
