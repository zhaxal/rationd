import Head from "next/head";
import AuthForm from "@/components/AuthForm";

export default function RegisterPage() {
  return (
    <>
      <Head>
        <title>Register — rationd</title>
      </Head>
      <AuthForm mode="register" />
    </>
  );
}
